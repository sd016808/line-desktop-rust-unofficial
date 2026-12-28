// The sound inside LINE's call packets: Opus at 48 kHz, in LINE's own wrapping (EAS2).
//
// A payload starts with a byte about the talking: the upper four bits number the stretches of it,
// and 8 is set when the last frame is the silence after one. The Opus frames follow. The first
// byte of a frame, which says what kind of Opus it is, is Opus's own, except that LINE gives the
// two lowest bits another meaning:
//   0 or 1  one frame; 1 when it holds a voice
//   3       several frames of this kind
//   2       several frames of different kinds: each has a byte like this, and the last one ends in 3
// With several frames come a byte with their number (and 0x80 if they differ in length), one bit
// for each CELT frame that holds a voice (the other kinds say so themselves), and the lengths.
//
// Ordinary Opus decoders cannot read that, so payloads are taken apart here into ordinary packets
// with one frame each, and put together from such packets.

const MAX_FRAME_BYTES = 1275;
const MAX_FRAMES = 48;

export interface Frame {
  /** An ordinary Opus packet with one frame. */
  packet: Uint8Array;
  /** Whether somebody is talking in it. The other side may leave out frames without a voice. */
  voice: boolean;
}

export interface Sound {
  /** Which stretch of talking this belongs to, from 0 to 15 and over again. */
  stretch: number;
  /** Nothing more comes for a while, because nobody is talking. */
  silence: boolean;
  frames: Frame[];
}

/** From configuration 16 up, frames are CELT. */
const isCelt = (kind: number) => kind >= 0x80;
/** The frames of the other kinds begin with a bit that says whether they hold a voice. */
const saysVoice = (data: Uint8Array) => (data[0] ?? 0) >= 0x80;

/** Whether the encoder has found a voice in a packet; it only says so for some kinds. */
export function encoderHeardVoice(packet: Uint8Array): boolean {
  return !isCelt(packet[0]) && saysVoice(packet.subarray(1));
}

/** Takes a payload apart; null if it cannot be read. */
export function unpackSound(payload: Uint8Array): Sound | null {
  if (payload.length < 2) return null;
  const stretch = payload[0] >> 4;
  const silence = (payload[0] & 8) !== 0;
  let at = 1;
  const kinds = [payload[at++]];
  if (!(kinds[0] & 2)) {
    const frame = frameOf(kinds[0], payload.subarray(at));
    return frame && { stretch, silence, frames: [{ ...frame, voice: (kinds[0] & 1) !== 0 }] };
  }
  while (!(kinds.at(-1)! & 1)) {
    const kind = payload[at++] ?? 0;
    if (!(kind & 2)) return null;
    kinds.push(kind);
  }
  const header = payload[at++] ?? 0;
  const count = Math.max(header & 0x3f, kinds.length);
  if (!(header & 0x3f) || header & 0x40 || count > MAX_FRAMES) return null;
  while (kinds.length < count) kinds.push(kinds.at(-1)!);

  let celtFrames = 0;
  const flags = payload.subarray(at, at += Math.ceil(kinds.filter(isCelt).length / 8));
  const lengths: number[] = [];
  if (header & 0x80) {
    for (let i = 1; i < count; i++) {
      const first = payload[at++] ?? NaN;
      lengths.push(first < 252 ? first : first + 4 * (payload[at++] ?? NaN));
    }
    lengths.push(payload.length - at - lengths.reduce((sum, n) => sum + n, 0));
  } else {
    lengths.push(...Array(count).fill(Math.floor((payload.length - at) / count)));
  }

  const frames: Frame[] = [];
  for (const [i, kind] of kinds.entries()) {
    // Not true for NaN either, when the payload was too short to say.
    if (!(lengths[i] >= 0)) return null;
    const frame = frameOf(kind, payload.subarray(at, at += lengths[i]));
    if (!frame) return null;
    if (isCelt(kind)) {
      frame.voice = ((flags[celtFrames >> 3] << (celtFrames & 7)) & 0x80) !== 0;
      celtFrames++;
    }
    frames.push(frame);
  }
  return { stretch, silence, frames };
}

function frameOf(kind: number, data: Uint8Array): Frame | null {
  if (data.length > MAX_FRAME_BYTES) return null;
  const packet = new Uint8Array(data.length + 1);
  packet[0] = kind & 0xfc;
  packet.set(data, 1);
  return { packet, voice: saysVoice(data) };
}

/** Whether a packet from an Opus encoder can be sent: it has to hold one frame, without padding. */
export function isSingleFrame(packet: Uint8Array): boolean {
  return packet.length > 0 && packet.length <= MAX_FRAME_BYTES + 1 && (packet[0] & 3) === 0;
}

/** Puts frames together into a payload. All of their packets have to be isSingleFrame(). */
export function packSound({ stretch, silence, frames }: Sound): Uint8Array {
  const start = ((stretch & 15) << 4) | (silence ? 8 : 0);
  if (frames.length === 1) {
    const [{ packet, voice }] = frames;
    const payload = new Uint8Array(packet.length + 1);
    payload[0] = start;
    payload.set(packet, 1);
    if (voice) payload[1] |= 1;
    return payload;
  }
  const kinds = frames.map(({ packet }) => packet[0]);
  const same = kinds.every((kind) => kind === kinds[0]);
  const datas = frames.map(({ packet }) => packet.subarray(1));
  const evenly = datas.every((data) => data.length === datas[0].length);
  const celt = frames.filter(({ packet }) => isCelt(packet[0]));
  const flags = new Uint8Array(Math.ceil(celt.length / 8));
  for (const [i, { voice }] of celt.entries()) if (voice) flags[i >> 3] |= 0x80 >> (i & 7);
  const head = [
    start,
    ...(same ? [kinds[0] | 3] : kinds.map((kind, i) => kind | (i === kinds.length - 1 ? 3 : 2))),
    frames.length | (evenly ? 0 : 0x80),
    ...flags,
    ...(evenly ? [] : datas.slice(0, -1).flatMap(({ length }) => codedLength(length))),
  ];
  const payload = new Uint8Array(head.length + datas.reduce((sum, data) => sum + data.length, 0));
  payload.set(head);
  let at = head.length;
  for (const data of datas) {
    payload.set(data, at);
    at += data.length;
  }
  return payload;
}

/** The length of a frame as Opus writes it: one byte, or two from 252 on (RFC 6716, 3.1). */
function codedLength(length: number): number[] {
  if (length < 252) return [length];
  const first = 252 + (length & 3);
  return [first, (length - first) / 4];
}
