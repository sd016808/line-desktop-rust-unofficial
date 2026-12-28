// Media encryption for calls: SRTP with AES-128 in counter mode and an 80-bit HMAC-SHA1 tag
// (RFC 3711), and the RTP headers around the audio.
//
// deno.json puts this module in place of linejs's own client/features/call/srtp.ts. That one does
// not notice when the 16-bit packet numbers of the stream being received start over, and from
// then on nothing the other side says can be decrypted. That happens within 44 minutes, and often
// much sooner because the first number is random. Here both directions keep count. This version
// also remembers the RTP header of each payload, which linejs's receive() leaves out, and lets the
// sender of a payload choose what its header says.

import { Buffer } from "node:buffer";
import { createCipheriv, createHmac, timingSafeEqual } from "node:crypto";

const KEY_BYTES = 16;
const SALT_BYTES = 14;
const AUTH_BYTES = 20;
const TAG_BYTES = 10;
/** A master key followed by its salt. */
export const SRTP_KEYING_LEN = KEY_BYTES + SALT_BYTES;

/** Where a stream's packet numbers are: the last one, and how often they have started over. */
interface Position {
  seq: number;
  rollovers: number;
}

export interface SrtpCryptoContext {
  cipherKey: Uint8Array;
  cipherSalt: Uint8Array;
  authKey: Uint8Array;
  /** By SSRC (stream id). */
  positions: Map<number, Position>;
}

export interface RtpHeader {
  payloadType: number;
  marker: boolean;
  seq: number;
  timestamp: number;
  ssrc: number;
  /** The content of the header extension, if there is one. */
  extension?: Uint8Array;
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** AES-128 in counter mode; encrypting and decrypting are the same operation. */
function aesCounter(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  const cipher = createCipheriv("aes-128-ctr", key, iv);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

/** Derives the session keys from the 30 bytes the two sides agreed on (RFC 3711, 4.3). */
export function deriveSrtpContext(masterKeying: Uint8Array): Promise<SrtpCryptoContext> {
  if (masterKeying.length !== SRTP_KEYING_LEN) {
    return Promise.reject(new Error(`SRTP 金鑰長度不對：${masterKeying.length}`));
  }
  const key = masterKeying.slice(0, KEY_BYTES);
  const derive = (label: number, length: number) => {
    const iv = new Uint8Array(16);
    iv.set(masterKeying.subarray(KEY_BYTES));
    iv[7] ^= label;
    return aesCounter(key, iv, new Uint8Array(length));
  };
  return Promise.resolve({
    cipherKey: derive(0, KEY_BYTES),
    authKey: derive(1, AUTH_BYTES),
    cipherSalt: derive(2, SALT_BYTES),
    positions: new Map(),
  });
}

function crypt(ctx: SrtpCryptoContext, ssrc: number, rollovers: number, seq: number, data: Uint8Array): Uint8Array {
  const iv = new Uint8Array(16);
  iv.set(ctx.cipherSalt);
  const at = view(iv);
  at.setUint32(4, at.getUint32(4) ^ ssrc);
  at.setUint32(8, at.getUint32(8) ^ rollovers);
  at.setUint16(12, at.getUint16(12) ^ seq);
  return aesCounter(ctx.cipherKey, iv, data);
}

function tagOf(ctx: SrtpCryptoContext, packet: Uint8Array, rollovers: number): Uint8Array {
  const count = new Uint8Array(4);
  view(count).setUint32(0, rollovers);
  return createHmac("sha1", ctx.authKey).update(packet).update(count).digest().subarray(0, TAG_BYTES);
}

/** How often the packet numbers had started over when `seq` was sent (RFC 3711, 3.3.1). */
function rolloversAt(position: Position, seq: number): number {
  const step = seq - position.seq;
  if (step < -0x8000) return position.rollovers + 1;
  if (step > 0x8000) return Math.max(0, position.rollovers - 1);
  return position.rollovers;
}

/** Moves a stream's position forward; a packet that arrives late leaves it alone. */
function advance(ctx: SrtpCryptoContext, ssrc: number, seq: number, rollovers: number): void {
  const now = ctx.positions.get(ssrc);
  if (!now || rollovers > now.rollovers || (rollovers === now.rollovers && seq > now.seq)) {
    ctx.positions.set(ssrc, { seq, rollovers });
  }
}

/** Encrypts an RTP packet and adds the tag. */
export function srtpEncrypt(ctx: SrtpCryptoContext, packet: Uint8Array): Promise<Uint8Array> {
  const { seq, ssrc } = readHeader(packet);
  const position = ctx.positions.get(ssrc);
  const rollovers = position ? rolloversAt(position, seq) : 0;
  const start = headerLength(packet);
  const out = new Uint8Array(packet.length + TAG_BYTES);
  out.set(packet.subarray(0, start));
  out.set(crypt(ctx, ssrc, rollovers, seq, packet.subarray(start)), start);
  out.set(tagOf(ctx, out.subarray(0, packet.length), rollovers), packet.length);
  advance(ctx, ssrc, seq, rollovers);
  return Promise.resolve(out);
}

/** Checks and decrypts an SRTP packet; rejects one that was not made with this key. */
// deno-lint-ignore require-await
export async function srtpDecrypt(ctx: SrtpCryptoContext, packet: Uint8Array): Promise<Uint8Array> {
  if (packet.length < 12 + TAG_BYTES) throw new Error("SRTP 封包太短");
  const body = packet.subarray(0, packet.length - TAG_BYTES);
  const tag = packet.subarray(body.length);
  const { seq, ssrc } = readHeader(body);
  const position = ctx.positions.get(ssrc);
  // The very first packet to arrive may already be from after the numbers started over.
  const candidates = position ? [rolloversAt(position, seq)] : [0, 1];
  const rollovers = candidates.find((count) => timingSafeEqual(tag, tagOf(ctx, body, count)));
  if (rollovers === undefined) throw new Error("SRTP auth tag mismatch");
  advance(ctx, ssrc, seq, rollovers);
  const start = headerLength(body);
  const out = new Uint8Array(body.length);
  out.set(body.subarray(0, start));
  out.set(crypt(ctx, ssrc, rollovers, seq, body.subarray(start)), start);
  return out;
}

// ---------- RTP ----------

/** What a payload's own header says instead of what linejs would write. */
type OwnHeader = Pick<RtpHeader, "marker" | "extension">;
const ownHeaders = new WeakMap<Uint8Array, OwnHeader>();

/** Chooses the header for a payload that is about to go to linejs's send(). */
export function setRtpHeader(payload: Uint8Array, header: OwnHeader): void {
  ownHeaders.set(payload, header);
}

export function buildRtp(options: {
  payloadType: number;
  seq: number;
  timestamp: number;
  ssrc: number;
  payload: Uint8Array;
  marker?: boolean;
  extensionProfile?: number;
  extensionData?: Uint8Array;
}): Uint8Array {
  const { payload, extensionProfile } = options;
  const own = ownHeaders.get(payload);
  const extension = own?.extension ?? options.extensionData ?? new Uint8Array(0);
  if (extension.length % 4) throw new Error("RTP 延伸標頭的長度必須是 4 的倍數");
  const start = extensionProfile === undefined ? 12 : 16 + extension.length;
  const packet = new Uint8Array(start + payload.length);
  const at = view(packet);
  packet[0] = extensionProfile === undefined ? 0x80 : 0x90;
  packet[1] = ((own?.marker ?? options.marker) ? 0x80 : 0) | (options.payloadType & 0x7f);
  at.setUint16(2, options.seq);
  at.setUint32(4, options.timestamp);
  at.setUint32(8, options.ssrc);
  if (extensionProfile !== undefined) {
    at.setUint16(12, extensionProfile);
    at.setUint16(14, extension.length / 4);
    packet.set(extension, 16);
  }
  packet.set(payload, start);
  return packet;
}

function readHeader(packet: Uint8Array): RtpHeader {
  if (packet.length < 12) throw new Error("RTP 封包太短");
  const at = view(packet);
  return {
    payloadType: packet[1] & 0x7f,
    marker: (packet[1] & 0x80) !== 0,
    seq: at.getUint16(2),
    timestamp: at.getUint32(4),
    ssrc: at.getUint32(8),
  };
}

function headerLength(packet: Uint8Array): number {
  let length = 12 + (packet[0] & 0x0f) * 4;
  if (packet[0] & 0x10) {
    if (packet.length < length + 4) throw new Error("RTP 標頭不完整");
    length += 4 + view(packet).getUint16(length + 2) * 4;
  }
  if (packet.length < length) throw new Error("RTP 標頭不完整");
  return length;
}

const headers = new WeakMap<Uint8Array, RtpHeader>();

/** The RTP header a payload from linejs's receive() came with. */
export function rtpHeaderOf(payload: Uint8Array): RtpHeader | undefined {
  return headers.get(payload);
}

export function parseRtp(packet: Uint8Array): RtpHeader & { payload: Uint8Array } {
  const header = readHeader(packet);
  const start = headerLength(packet);
  if (packet[0] & 0x10) header.extension = packet.subarray(16 + (packet[0] & 0x0f) * 4, start);
  const payload = packet.subarray(start);
  headers.set(payload, header);
  return { ...header, payload };
}
