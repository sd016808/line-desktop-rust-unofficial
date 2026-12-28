// A stand-in for LINE's call server on this computer, with the other person's phone or a group's
// call behind it, so calls can be tested without LINE. The message layouts follow linejs's own
// transport tests (https://github.com/evex-dev/linejs, MIT licence).

import { Buffer } from "node:buffer";
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { isFeedback } from "../src/feedback.ts";
import {
  buildRtp,
  deriveSrtpContext,
  parseRtp,
  type RtpHeader,
  type SrtpCryptoContext,
  srtpDecrypt,
  srtpEncrypt,
} from "../src/srtp.ts";

// linejs does not export these, and Deno only lets them be loaded at run time.
const PLANET = "https://jsr.io/@evex/linejs/3.6.14/client/features/call/planet";
const {
  aesCtrDecrypt,
  aesCtrEncrypt,
  buildDirectionLabel,
  buildPlanetCtrIv,
  deriveCallKeys,
  derivePlanetMediaKeyingVariants,
  derivePlanetMediaStreamKeying,
  generateEphemeralKeypair,
  hmacTag,
  tagEquals,
} = await import(`${PLANET}/crypto.ts`);
const { makeChunkHdr } = await import(`${PLANET}/framing.ts`);
const {
  CC_MSG,
  CC_MSG_NAMES,
  decodeCcConnReq,
  decodeCcRelReq,
  decodeFields,
  decodeNativeSetupOffer,
  decodePlanetMsg,
  encodeVarint,
  MC_MSG_NAMES,
  packCcConnReq,
  packCcConnRsp,
  packCcRelReq,
  packCcSetupRsp,
  packNativeGroupParticipateOffer,
  packNativeSetupOffer,
  packPlanetCcMsg,
  packPlanetMsg,
  wrapCcMsg,
} = await import(`${PLANET}/schema.ts`);

interface Keys {
  encKey: Uint8Array;
  macKey: Uint8Array;
  ctrBase: Uint8Array;
}
interface Message {
  hdr: { tranId: Uint8Array; tranSeq: number; locNonce: bigint };
  cc?: { bodyTag: number; bodyBytes: Uint8Array; hdr: { cid: string; srcChanId: bigint } };
  mc?: { bodyTag: number };
  scBytes?: Uint8Array;
}
interface Release {
  relCode?: number;
  releaser?: string;
  roomDestroy?: boolean;
}
export type Sound = RtpHeader & { payload: Uint8Array };

/** The numbers the server gives out in a group's call; they are part of linejs's own offer. */
export const GROUP = { audioDown: 103, audioUp: 203, dataUp: 223, dataDown: 123, receiver: 6803 };

const HEADER = 6;
const BOOTSTRAP = 2 + 16 + 33;
const SECURITY = 5;
const TAG = 16;

const join = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const u16 = (value: number) => [(value >>> 8) & 0xff, value & 0xff];

/** One connection from the app. */
interface Session {
  from: RemoteInfo;
  recv: Keys;
  send: Keys;
  request: Message;
  sequence: number;
}

export class Relay {
  /** Requests to ignore, as if they were lost on the way. */
  dropRequests = 0;
  /** What the app sent: "setup_req", "conn_rsp" and so on. */
  readonly messages: string[] = [];
  readonly releases: Release[] = [];
  /** Sound from the app, decrypted. */
  readonly sounds: Sound[] = [];
  /** What the app says about the packets it gets in a group's call, and its packets on the data stream. */
  readonly reports: Uint8Array[] = [];
  readonly datas: Sound[] = [];
  /** What the app asked for to join a group's call, and what it is told. */
  readonly routeRequests: Record<string, unknown>[] = [];
  groupCall: Record<string, unknown> = { online: false };
  joinReply = { result: 0, relCode: 0 };
  setupReply: Record<string, unknown> = { result: 0, aliveRptInterval: 5, noAnsToSec: 30 };
  verifyResult = 0;
  offerVideo = false;
  /** Whether the caller's phone completes the connection when the app answers. */
  completes = true;
  /** Uses keys other than those of LINE's Android app. */
  otherKeys = false;

  #socket: Socket;
  #routeKey = generateEphemeralKeypair();
  #phoneKey = generateEphemeralKeypair();
  #phone = {
    mediaPubKey: this.#phoneKey.publicKey,
    mediaKeyId: 0x33445566,
    mediaNonce: crypto.getRandomValues(new Uint8Array(16)),
    mediaSecret: crypto.getRandomValues(new Uint8Array(30)),
  };
  #session?: Session;
  #sound?: { send: SrtpCryptoContext; recv: SrtpCryptoContext; data?: SrtpCryptoContext };
  #waiting: Array<() => void> = [];
  #error?: unknown;

  private constructor(socket: Socket) {
    this.#socket = socket;
    socket.on("message", (data, from) => {
      this.#receive(new Uint8Array(data), from).catch((error) => this.#error = error).finally(() => {
        for (const check of this.#waiting) check();
      });
    });
  }

  static async start(): Promise<Relay> {
    const socket = createSocket("udp4");
    await new Promise<void>((done) => socket.bind({ address: "127.0.0.1", port: 0 }, () => done()));
    return new Relay(socket);
  }

  stop(): Promise<void> {
    return new Promise((done) => this.#socket.close(() => done()));
  }

  get port(): number {
    return this.#socket.address().port;
  }

  #commParam(): string {
    return JSON.stringify({ mpkey: this.#routeKey.publicKey.toBase64() });
  }

  /** What LINE answers when the app asks to call `to`. */
  route(to: string) {
    return {
      voipAddress: "127.0.0.1",
      voipUdpPort: this.port,
      voipAddress6: "",
      toMid: to,
      fromToken: "from-token",
      fromZone: "TW",
      toZone: "TW",
      commParam: this.#commParam(),
      stid: "stid",
      stnpk: "",
    };
  }

  /** What LINE answers when the app asks to join a group's call. */
  groupRoute(request: Record<string, unknown>) {
    this.routeRequests.push(request);
    return {
      token: "group-token",
      hostMid: "",
      voipAddress: "127.0.0.1",
      voipUdpPort: this.port,
      voipAddress6: "",
      fromZone: "TW",
      commParam: this.#commParam(),
      polarisAddress: "127.0.0.1",
      polarisUdpPort: this.port,
      polarisZone: "TW",
      orionAddress: "127.0.0.1",
      stnpk: "",
    };
  }

  /** LINE's announcement of a call to the app. */
  announcement(caller: string, callId: string, changes: Record<string, unknown> = {}) {
    return {
      type: "NOTIFIED_RECEIVED_CALL",
      createdTime: Date.now(),
      param1: caller,
      param2: "from-token",
      param3: JSON.stringify({
        k: "CA",
        n: "from-token",
        vs: callId,
        vfz: "TW",
        vtz: "TW",
        h: "127.0.0.1",
        p: String(this.port),
        vc: this.#commParam(),
        ...changes,
      }),
    };
  }

  /** Waits until something is true of what has arrived. */
  async until(what: string, condition: () => boolean): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const check = () => {
      if (this.#error) reject(this.#error);
      else if (condition()) resolve();
    };
    this.#waiting.push(check);
    const timer = setTimeout(() => reject(new Error(`一直沒有等到：${what}（收到 ${this.messages.join("、")}）`)), 3_000);
    check();
    try {
      await promise;
    } finally {
      clearTimeout(timer);
      this.#waiting.splice(this.#waiting.indexOf(check), 1);
    }
  }

  // ---------- What the other person does ----------

  /** Answers a call from the app. */
  async answer(): Promise<void> {
    const setup = this.#session!.request;
    const fields: Array<{ tag: number; value: unknown }> = decodeFields(setup.cc!.bodyBytes);
    const offer = fields.find((field) => field.tag === 9)?.value;
    await this.#agreeOnKeys(decodeNativeSetupOffer(offer));
    await this.#send(CC_MSG.CONN_REQ, packCcConnReq({
      answer: packNativeSetupOffer(this.#phone),
      mChanId: 0x2002n,
      netType: 1,
      unavailToSec: 120,
      oCapas: [1, 2, 3],
      features: [],
    }));
  }

  /** Ends the call, before or after it was answered. */
  async release(releaser: string, relCode = 1, relPhrase?: string): Promise<void> {
    await this.#send(CC_MSG.REL_REQ, packCcRelReq({ relCode, releaser, relPhrase }));
  }

  async sendSound(payload: Uint8Array, header: { seq: number; timestamp: number; payloadType?: number }): Promise<void> {
    const ssrc = this.#sound!.data ? GROUP.audioDown : 101;
    const packet = buildRtp({ payloadType: 96, ssrc, payload, ...header });
    await this.#transmit(await srtpEncrypt(this.#sound!.send, packet));
  }

  /** Sends a packet that is not encrypted. */
  sendPlain(packet: Uint8Array): Promise<void> {
    return this.#transmit(packet);
  }

  // ---------- Protocol ----------

  async #agreeOnKeys(
    app: { mediaPubKey: Uint8Array; mediaKeyId: number; mediaNonce: Uint8Array },
  ): Promise<void> {
    const { variants } = derivePlanetMediaKeyingVariants({
      local: {
        privateKey: this.#phoneKey.privateKey,
        publicKey: this.#phone.mediaPubKey,
        mediaKeyId: this.#phone.mediaKeyId,
        mediaNonce: this.#phone.mediaNonce,
      },
      peer: { publicKey: app.mediaPubKey, mediaKeyId: app.mediaKeyId, mediaNonce: app.mediaNonce },
    });
    const [send, recv] = this.otherKeys
      ? [variants["local-peer/peer"], variants["peer-local/local"]]
      : [variants["peer-local/local"], variants["local-peer/peer"]];
    this.#sound = {
      send: await deriveSrtpContext(derivePlanetMediaStreamKeying(send, "AUDIO")),
      recv: await deriveSrtpContext(derivePlanetMediaStreamKeying(recv, "AUDIO")),
    };
  }

  /** The app has joined a group's call: gives out numbers and keys. */
  async #letIn(message: Message): Promise<void> {
    const fields: Array<{ tag: number; value: unknown }> = decodeFields(message.cc!.bodyBytes);
    const theirs: Uint8Array = decodeNativeSetupOffer(fields.find((field) => field.tag === 11)?.value).mediaSecret;
    const ours = this.#phone.mediaSecret;
    const context = (secret: Uint8Array, stream: string) => deriveSrtpContext(derivePlanetMediaStreamKeying(secret, stream));
    const number = (tag: number, value: number) => join(encodeVarint(tag << 3), encodeVarint(value));
    const channel = number(7, 0x3003);
    // First only a sign that the request has arrived.
    await this.#send(CC_MSG.PARTICIPATE_RSP, channel, { first: true, replyTo: message });
    const answer: Uint8Array = packNativeGroupParticipateOffer({ mediaSecret: ours });
    const { result, relCode } = this.joinReply;
    const body = join(
      number(1, result),
      ...(relCode ? [number(2, relCode)] : []),
      encodeVarint((6 << 3) | 2),
      encodeVarint(answer.length),
      answer,
      channel,
      number(102, 5),
    );
    this.#sound = {
      send: await context(ours, "AUDIO"),
      recv: await context(theirs, "AUDIO"),
      data: await context(theirs, "DATA"),
    };
    await this.#send(CC_MSG.PARTICIPATE_RSP, body, { replyTo: message });
  }

  async #receive(wire: Uint8Array, from: RemoteInfo): Promise<void> {
    if (isFeedback(wire)) {
      this.reports.push(wire);
      return;
    }
    if ((wire[0] & 0xc0) === 0x80 && wire.length >= 12 && this.#sound) {
      const { recv, data } = this.#sound;
      if (data && (wire[1] & 0x7f) === 101) this.datas.push(parseRtp(await srtpDecrypt(data, wire)));
      else this.sounds.push(parseRtp(await srtpDecrypt(recv, wire)));
      return;
    }
    const isFirst = wire[4] === 0x06 && wire[5] === 0x02;
    if (isFirst && this.dropRequests > 0) {
      this.dropRequests--;
      this.messages.push("（遺失）");
      return;
    }
    let recv = this.#session?.recv;
    let send = this.#session?.send;
    if (isFirst) {
      const label = (wire[HEADER] << 8) | wire[HEADER + 1];
      const pub = wire.slice(HEADER + 18, HEADER + BOOTSTRAP);
      const keys = (seed: Uint8Array, id: number) =>
        deriveCallKeys({ mpkey: pub, local: this.#routeKey, bootstrapSeed: seed, sendLabel: id, recvLabel: id });
      recv = keys(wire.slice(HEADER + 2, HEADER + 18), label).recv;
      send = keys(this.#seed, 7).send;
    }
    if (!recv || !send) return;
    const body = wire.subarray(0, -TAG);
    if (!tagEquals(wire.subarray(-TAG), hmacTag(recv.macKey, body))) return;
    const iv = buildPlanetCtrIv(recv.ctrBase, (wire[2] << 8) | wire[3]);
    const plain: Uint8Array = aesCtrDecrypt(recv.encKey, iv, body.subarray(HEADER + (isFirst ? BOOTSTRAP + SECURITY : 0)));
    // Packets that only open the way through a router.
    if (plain.length === 519 || plain.length === 10) return;
    const message: Message = decodePlanetMsg(plain);
    if (!message.cc) {
      this.messages.push(message.scBytes ? "keepalive" : MC_MSG_NAMES[message.mc?.bodyTag ?? 0] ?? "其他");
      return;
    }
    const tag = message.cc.bodyTag;
    this.messages.push(CC_MSG_NAMES[tag]);
    if (isFirst) this.#session = { from, recv, send, request: message, sequence: 0x5100 };
    await this.#handle(tag, message);
  }

  #seed = crypto.getRandomValues(new Uint8Array(16));

  async #handle(tag: number, message: Message): Promise<void> {
    if (tag === CC_MSG.SETUP_REQ) {
      await this.#send(CC_MSG.SETUP_RSP, packCcSetupRsp(this.setupReply), { first: true });
    } else if (tag === CC_MSG.PARTICIPATE_REQ) {
      await this.#letIn(message);
    } else if (tag === CC_MSG.VERIFY_REQ) {
      const offer: Uint8Array = packNativeSetupOffer(this.#phone);
      if (this.offerVideo) enableVideo(offer);
      const body = join(Uint8Array.from([8, this.verifyResult, 50]), encodeVarint(offer.length), offer);
      await this.#send(CC_MSG.VERIFY_RSP, body, { first: true, replyTo: message, msgId: 0x2242 });
    } else if (tag === CC_MSG.CONN_REQ) {
      await this.#agreeOnKeys(decodeNativeSetupOffer(decodeCcConnReq(message.cc!.bodyBytes).answer));
      await this.#send(CC_MSG.CONN_RSP, packCcConnRsp({ mChanId: 666n }), { replyTo: message, msgId: 0x2344 });
      if (!this.completes) return;
      const done = packCcConnRsp({ result: 0, mChanId: 666n });
      await this.#send(CC_MSG.CONN_RSP, done, { replyTo: message, msgId: 0x2244 });
    } else if (tag === CC_MSG.REL_REQ) {
      this.releases.push(decodeCcRelReq(message.cc!.bodyBytes));
    }
  }

  async #send(
    tag: number,
    body: Uint8Array,
    options: { first?: boolean; replyTo?: Message; msgId?: number } = {},
  ): Promise<void> {
    const { request, send } = this.#session!;
    const sequence = this.#session!.sequence++;
    const header = (options.replyTo ?? request).hdr;
    const plain: Uint8Array = packPlanetMsg(
      {
        userId: "u-server",
        msgId: options.msgId ?? 0x2100 + tag,
        sessId: this.#seed,
        tranId: options.replyTo ? header.tranId : crypto.getRandomValues(new Uint8Array(16)),
        tranSeq: options.replyTo ? header.tranSeq : sequence,
        locNonce: 555n,
        rmtNonce: header.locNonce,
      },
      {
        kind: "cc",
        data: packPlanetCcMsg(
          { cid: request.cc!.hdr.cid, srcChanId: 444n, dstChanId: request.cc!.hdr.srcChanId },
          wrapCcMsg(tag, body),
        ),
      },
    );
    const sealed: Uint8Array = aesCtrEncrypt(send.encKey, buildPlanetCtrIv(send.ctrBase, sequence), plain);
    const size = u16(plain.length);
    const extra = options.first
      ? join(
        buildDirectionLabel(7),
        this.#seed,
        this.#routeKey.publicKey,
        Uint8Array.from([0, 0, 0, 0x28 | (size[0] & 7), size[1]]),
      )
      : new Uint8Array(0);
    const length = HEADER + extra.length + sealed.length + TAG;
    const chunk: number = makeChunkHdr((((length - 4) << 5) | (options.first ? 0x1d : 0x0d)) & 0xffff);
    const tail = options.first ? [0x06, 0x02] : [0x18 | (size[0] & 7), size[1]];
    const frame = join(Uint8Array.from([chunk & 0xff, chunk >>> 8, ...u16(sequence), ...tail]), extra, sealed);
    await this.#transmit(join(frame, hmacTag(send.macKey, frame)));
  }

  #transmit(packet: Uint8Array): Promise<void> {
    const { port, address } = this.#session!.from;
    return new Promise((done, fail) =>
      this.#socket.send(Buffer.from(packet), port, address, (error) => error ? fail(error) : done())
    );
  }
}

/** Turns the video part of an offer on, as a video call has it: name "V", then field 3 set to 1. */
function enableVideo(offer: Uint8Array): void {
  for (let i = 0; i < offer.length - 4; i++) {
    if (offer[i] === 0x0a && offer[i + 1] === 1 && offer[i + 2] === 0x56) {
      const flag = offer.indexOf(0x18, i + 3);
      offer[flag + 1] = 1;
      return;
    }
  }
  throw new Error("找不到視訊的部分");
}

/**
 * Whether LINE's server would play a packet to the others in a group's call, when all the places for
 * talkers are taken. It looks at the header extension only, never at the sound.
 */
export function wouldPlay({ extension, payload }: Sound): boolean {
  if (!extension || extension[0] !== 1 || payload[0] & 8) return false;
  const [flags, states, loudness] = extension.subarray(2);
  if (!(flags & 0x80) || !(flags & 0x40)) return false;
  const count = (states >> 6) + 1;
  const talking = Array.from({ length: count }, (_, i) => (states >> (4 - 2 * i)) & 3).includes(2);
  return talking && -(loudness & 0x7f) > -36;
}
