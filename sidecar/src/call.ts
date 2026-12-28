// Voice calls, with a friend and in groups: placing, answering, joining and ending them, and
// passing the sound through.
//
// LINE connects everyone through a server over UDP, which linejs's PlanetTransport speaks to.
// This module decides what happens when, one call at a time, and tells the UI with events:
//   call.state   where the call is now (CallState)
//   call.audio   sound from the other side, or from everyone else in a group (CallSound)
//   call.missed  a call that came in but cannot be answered here (MissedCall)
// The UI records and plays the sound; what it records comes in through sendSound().

import type { Client } from "@evex/linejs";
import { parseIncomingAudioCall, PlanetTransport, type PlanetTransportOpts } from "@evex/linejs/call";
import type { Operation } from "@evex-dev/linejs-types";
import { REPAIR_TYPE, type Streams } from "./feedback.ts";
import { GroupSound } from "./group-sound.ts";
import { emit, errorMessage, log } from "./io.ts";
import { encoderHeardVoice, isSingleFrame, packSound, unpackSound } from "./opus.ts";
import { type Piece, PIECE_SAMPLES } from "./speech.ts";
import { rtpHeaderOf, setRtpHeader } from "./srtp.ts";
import { latestSocket } from "./udp.ts";
import { field, listOf, requireString } from "./util.ts";

export type CallPhase =
  /** Asking LINE to set the call up, or to let this account join a group's call. */
  | "calling"
  /** Ringing on the other side. */
  | "ringing"
  /** Someone is calling this account. */
  | "incoming"
  /** Answered here; the sound is not through yet. */
  | "connecting"
  | "active"
  | "ended";

export interface Person {
  mid: string;
  name?: string;
  picture?: string;
}

export interface CallState {
  id: string;
  /** The other person, or the group. */
  peer: string;
  name?: string;
  picture?: string;
  /** A group's call. Nobody has to answer it: everyone in the group can join while it goes on. */
  group?: true;
  /** Who is in the group's call, this account included. */
  members?: Person[];
  outgoing: boolean;
  phase: CallPhase;
  /** Once ended: why, unless someone simply hung up. */
  message?: string;
}

export interface CallSound {
  id: string;
  /** Where the first frame belongs on the other side's clock, in samples at 48 kHz. */
  at: number;
  /** Opus packets with one frame each, in base64. */
  frames: string[];
}

export interface MissedCall {
  peer: string;
  name?: string;
  picture?: string;
  /** Already in a call, a kind of call this app cannot take, or it could not be reached. */
  why: "busy" | "unsupported" | "failed";
  /** An invitation to the call of this group: it can be joined, but not answered. */
  group?: string;
}

/** A group's call, seen from outside. */
export interface GroupCall {
  online: boolean;
  video: boolean;
  members: Person[];
}

export interface CallSetup {
  me: (client: Client) => string;
  /** Names and pictures of people and groups. */
  lookup: (client: Client, mids: string[]) => Promise<Person[]>;
  /** This installation's id for LINE's call servers: 32 random bytes in base64, kept for good. */
  deviceId: () => string;
  times?: Partial<typeof TIMES>;
}

interface Call {
  state: CallState;
  /** Whether the UI has been told about it. */
  announced: boolean;
  /** linejs reads these while the call runs, so timeoutMs can change between steps. */
  options: PlanetTransportOpts;
  transport?: PlanetTransport;
  /** The server that the transport is connected to. */
  server?: { host: string; port: number };
  /** Only in a group's call. */
  groupSound?: GroupSound;
  /** LINE's id for a call that came in. */
  lineId?: string;
  over: PromiseWithResolvers<void>;
  answered: PromiseWithResolvers<void>;
  /** When the current phase began. */
  since: number;
  lastPacketAt: number;
  /** The payload type of sound packets, and the names of the control messages seen so far. */
  soundType: number;
  heard: Set<string>;
  release?: { code: string; phrase: string; by: string };
  /** What LINE's server said to joining a group's call. */
  joinReply?: string;
  sentPiece?: number;
  counts: {
    sent: number;
    sendFailed: number;
    received: number;
    repairs: number;
    unreadable: number;
    undecryptable: number;
  };
}

const USER_MID = /^u[0-9a-f]{32}$/;
/** Groups, and rooms: chats with several people that are not a group. */
const GROUP_MID = /^[cr][0-9a-f]{32}$/;
/** Waiting times in milliseconds. */
const TIMES = {
  /** For LINE to tell which call server to use. */
  route: 20_000,
  /** For the call server to reply. UDP can lose a request, so each gets two tries. */
  reply: 5_000,
  /** For a call answered here to get through: the caller's phone has to reply as well. */
  connect: 15_000,
  /** LINE stops ringing by itself after about a minute. */
  ring: 65_000,
  /** With nothing at all from the call server for this long, the connection is gone. */
  lost: 120_000,
  /** How often to ask who is in a group's call. */
  members: 5_000,
};
/** Older announcements are left over from while the app was closed. */
const ANNOUNCEMENT_MS = 10 * 60_000;
const FRESH_MS = 90_000;

const TOO_LATE = "這通電話已經結束，或在別的裝置接聽了。";
const UNREACHABLE = "連不上 LINE 的通話伺服器，可能是網路、防火牆或 VPN 擋住了。";

/** Stops the steps of a call that has already ended. */
class CallOver extends Error {}
/** An error whose message is meant for the user as it is. */
class Refusal extends Error {}

let setup: CallSetup | null = null;
let current: Call | null = null;
let count = 0;
/** LINE may announce the same call several times. */
let seen: string[] = [];
/**
 * Which keys the sound is encrypted with. This is what LINE's Android app uses. If nothing from
 * the other side can be decrypted, the next call tries every kind linejs knows ("auto").
 */
let mediaKeyMode: PlanetTransportOpts["mediaKeyMode"] = "audio-reverse-stage";

export function setUpCalls(value: CallSetup): void {
  setup = value;
}

function requireSetup(): CallSetup & { times: typeof TIMES } {
  if (!setup) throw new Error("通話功能還沒準備好");
  return { ...setup, times: { ...TIMES, ...setup.times } };
}

// ---------- State ----------

function newCall(client: Client, about: Pick<CallState, "peer" | "outgoing" | "group">, lineId?: string): Call {
  const { me, deviceId, times } = requireSetup();
  const { appVersion, systemName, systemVersion } = client.base.deviceDetails;
  const { outgoing, group } = about;
  const id = `call-${Date.now().toString(36)}-${++count}`;
  const call: Call = {
    state: { ...about, id, phase: outgoing ? "calling" : "incoming" },
    announced: false,
    options: {
      localMid: me(client),
      deviceId: deviceId(),
      deviceInfo: ["ANDROID", appVersion, systemName, systemVersion].join("\t"),
      timeoutMs: times.reply,
      mediaKeyMode: group ? "audio-secret-sender" : mediaKeyMode,
      // For calls made here LINE says how often it wants to hear from us.
      keepaliveIntervalMs: outgoing ? undefined : 10_000,
      debug: (event) => watch(call, event),
    },
    lineId,
    over: Promise.withResolvers(),
    answered: Promise.withResolvers(),
    since: Date.now(),
    lastPacketAt: Date.now(),
    soundType: 96,
    heard: new Set(),
    counts: { sent: 0, sendFailed: 0, received: 0, repairs: 0, unreadable: 0, undecryptable: 0 },
  };
  current = call;
  return call;
}

/** Moves the call to another phase and tells the UI. */
function enter(call: Call, phase: CallPhase): void {
  log(`通話 ${call.state.id}：${phase}（上一階段 ${((Date.now() - call.since) / 1000).toFixed(1)} 秒）`);
  call.state.phase = phase;
  call.since = Date.now();
  call.announced = true;
  emit("call.state", call.state);
}

/** Adds the name and picture of the other person or the group once they are known. */
async function identify(client: Client, call: Call): Promise<void> {
  const [{ name, picture }] = await requireSetup().lookup(client, [call.state.peer]);
  Object.assign(call.state, { name, picture });
  if (call.announced && call.state.phase !== "ended") emit("call.state", call.state);
}

/**
 * Ends the call. The other side is told, except with `quietly`: for a call that rang here without
 * being answered, telling LINE would mean declining it, even when it was answered on the phone.
 */
function finish(call: Call, message?: string, quietly = false): Promise<void> {
  if (call.state.phase === "ended") return Promise.resolve();
  if (call.state.phase === "active") report(call);
  if (current === call) current = null;
  call.state.message = message;
  if (call.announced) enter(call, "ended");
  else call.state.phase = "ended";
  call.over.resolve();
  const { transport } = call;
  if (!transport) return Promise.resolve();
  // close() after the other side has ended the call only frees the socket.
  const closing = quietly ? transport.ended.then(() => transport.close()) : transport.close();
  return closing.catch((error) => log("結束通話時出錯：", errorMessage(error)));
}

function report(call: Call): void {
  const { sent, sendFailed, received, repairs, unreadable, undecryptable } = call.counts;
  log(
    `通話 ${call.state.id} 的聲音：送出 ${sent} 個封包（另有 ${sendFailed} 個失敗），` +
      `收到 ${received} 個（其中 ${unreadable} 個看不懂），另有 ${repairs} 個備援、${undecryptable} 個解不開`,
  );
  if (call.groupSound) {
    const { arrived, lost } = call.groupSound.delivered;
    log(`LINE 的伺服器回報：收到這邊 ${arrived} 個封包，遺失 ${lost} 個`);
  } else if (!received && undecryptable >= 20 && mediaKeyMode !== "auto") {
    mediaKeyMode = "auto";
    log("對方的聲音全都解不開，下一通會逐一嘗試其他金鑰");
  }
}

/** Follows what linejs reports about a call: keeps the log useful, without personal data. */
function watch(call: Call, event: Record<string, unknown>): void {
  switch (event.type) {
    case "recv":
      call.lastPacketAt = Date.now();
      break;
    case "planet_msg": {
      const name = String(event.cc || event.mc || "");
      if (!name || call.heard.has(name)) break;
      call.heard.add(name);
      log(`通話 ${call.state.id} 收到 ${name}`);
      break;
    }
    case "rel_req":
      call.release = {
        code: String(event.relCode ?? "無"),
        phrase: String(event.relPhrase ?? ""),
        by: String(event.releaser ?? ""),
      };
      log(`通話 ${call.state.id} 被結束：代碼 ${call.release.code}，說明「${call.release.phrase}」，由「${call.release.by}」`);
      break;
    case "participate_rsp":
      call.joinReply = `結果 ${event.result ?? "無"}，代碼 ${event.relCode ?? "無"}`;
      log(`通話 ${call.state.id} 要求加入群組通話：${call.joinReply}`);
      break;
    case "mc_data_rsp":
      log(`通話 ${call.state.id} 登記聲音：結果 ${event.result ?? "無"}，代碼 ${event.relCode ?? "無"}`);
      break;
    case "media_configured":
      if (typeof event.payloadType === "number") call.soundType = event.payloadType;
      log(`通話 ${call.state.id} 的聲音：位址來自 ${event.endpoint}，類型 ${event.payloadType}，金鑰 ${event.activeMediaKeyMode}`);
      break;
    case "media_key_selected":
      log(`通話 ${call.state.id} 的聲音改用金鑰 ${event.mode}`);
      break;
    case "media_decrypt_fail":
      // LINE also sends a data stream with keys of its own, which is of no use here.
      if (event.rtpPayloadType === call.soundType) call.counts.undecryptable++;
      break;
  }
}

// ---------- Setting up ----------

/** Waits for a step of the call, unless the call ends first. */
function step<T>(call: Call, work: Promise<T>): Promise<T> {
  return Promise.race([
    work,
    call.over.promise.then(() => {
      throw new CallOver();
    }),
  ]);
}

function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Error(message)), ms);
  return Promise.race([work, late.promise]).finally(() => clearTimeout(timer));
}

const noReply = (error: unknown) => /reply timeout/i.test(errorMessage(error));
const released = (error: unknown) => (error as { code?: unknown })?.code === "PLANET_REMOTE_RELEASE";

type Route = Parameters<PlanetTransport["connect"]>[0]["route"];

/**
 * Opens a connection and makes the first request on it. If no reply comes it tries once more, at
 * the next address when LINE gave several (linejs itself only uses the first).
 */
async function reach<T>(
  call: Call,
  getRoute: () => Promise<Route>,
  request: (transport: PlanetTransport) => Promise<T>,
): Promise<T> {
  for (let tries = 0;; tries++) {
    const transport = new PlanetTransport(call.options);
    call.transport = transport;
    try {
      const route = await step(call, getRoute());
      const hosts = route.voipAddress.split(",");
      const host = hosts[tries % hosts.length];
      call.server = { host, port: route.voipUdpPort };
      await step(call, transport.connect({ route: { ...route, voipAddress: host } }));
      return await step(call, request(transport));
    } catch (error) {
      if (tries === 1 || !noReply(error)) throw error;
      log("LINE 的通話伺服器沒有回應，再試一次");
      call.transport = undefined;
      transport.close().catch((e) => log("關閉連線時出錯：", errorMessage(e)));
    }
  }
}

/** What to tell the user when a step failed. */
function explain(call: Call, error: unknown): string {
  if (error instanceof Refusal) return error.message;
  const text = errorMessage(error);
  const { outgoing, phase, group } = call.state;
  if (group) {
    if (noReply(error)) return UNREACHABLE;
    if (released(error)) return `LINE 沒有讓你加入群組通話（代碼 ${call.release?.code}）。`;
    if (/participation rejected/.test(text)) return `LINE 沒有讓你加入群組通話（${call.joinReply}）。`;
    return `加入不了群組通話：${text}`;
  }
  if (released(error) || /CONN rejected/.test(text)) {
    if (!outgoing) return TOO_LATE;
    if (phase === "calling") return `LINE 沒有接通這通電話（代碼 ${call.release?.code}）。`;
    if (/busy/i.test(call.release?.phrase ?? "")) return "對方正在通話中。";
    // LINE lets it ring for at least half a minute before it gives up.
    return Date.now() - call.since < 25_000 ? "對方拒接，或正在忙線中。" : "對方沒有接聽。";
  }
  if (noReply(error)) {
    if (phase === "calling") return UNREACHABLE;
    return phase === "ringing" ? "對方沒有接聽。" : "對方的電話沒有回應，沒有接通。";
  }
  if (/INVALID_STATE/.test(text)) return "LINE 沒有接受這通電話，可能是你們還不是好友，或對方不接受來電。";
  return outgoing ? `電話打不出去：${text}` : `電話接不起來：${text}`;
}

async function place(client: Client, call: Call): Promise<void> {
  const to = call.state.peer;
  const { times } = requireSetup();
  const invited = await reach(
    call,
    () => {
      const asked = client.call.acquireRoute({ to, callType: "AUDIO", fromEnvInfo: { devname: "Android" } });
      return within(asked, times.route, "LINE 沒有回應");
    },
    (transport) => transport.inviteDetailed({ to }),
  );
  const reply = invited.setupRsp;
  log(`撥號回應：結果 ${reply?.result}，代碼 ${reply?.relCode}，回報間隔 ${reply?.aliveRptInterval}，響鈴上限 ${reply?.noAnsToSec}`);
  if (reply?.result || reply?.relCode) {
    throw new Error(`LINE 沒有接通（代碼 ${reply.relCode || reply.result}）`);
  }
  enter(call, "ringing");
  // LINE's own limit comes first, if it gives one; this is for when its message gets lost.
  const limit = reply?.noAnsToSec ? reply.noAnsToSec * 1000 + 5_000 : 0;
  const timeoutMs = Math.max(times.ring, limit);
  const answer = await step(call, call.transport!.waitForAnswerDetailed({ timeoutMs, autoConnRsp: true }));
  if (!answer.mediaReady) throw new Error("對方接了，但沒辦法建立聲音連線");
  activate(client, call);
}

/** Runs the steps of a call and ends it when one fails. */
function run(call: Call, steps: Promise<void>): void {
  steps.catch((error) => {
    if (error instanceof CallOver) return;
    log(`通話 ${call.state.id} 失敗：${errorMessage(error)}`);
    finish(call, explain(call, error));
  });
}

/**
 * Calls a friend, or joins a group's call, which starts one if there is none. The progress follows
 * as call.state events.
 */
export function startCall(client: Client, params: Record<string, unknown>): CallState {
  const peer = requireString(params, "chatId");
  const group = GROUP_MID.test(peer) || undefined;
  if (!group && (!USER_MID.test(peer) || peer === requireSetup().me(client))) {
    throw new Error("只能打給好友或群組");
  }
  if (current) throw new Error("你已經在通話中");
  const call = newCall(client, { peer, outgoing: true, group });
  enter(call, "calling");
  identify(client, call).catch((error) => log("查不到對方的名稱：", errorMessage(error)));
  run(call, group ? joinGroup(client, call) : place(client, call));
  return call.state;
}

// ---------- Calls in groups ----------

async function askGroupCall(client: Client, chatMid: string) {
  let reply: unknown;
  try {
    reply = await client.call.getGroupCall(chatMid);
  } catch (error) {
    // LINE may call it an error that there is none.
    if ((error as { type?: unknown }).type !== "RequestError") throw error;
    log("問不到群組通話，當成沒有：", errorMessage(error));
  }
  const online = field(reply, "online", 1) === true;
  const kind = field(reply, "mediaType", 6);
  const mids = online ? listOf(field(reply, "memberMids", 4)).map(String).filter((mid) => USER_MID.test(mid)) : [];
  return { online, video: online && kind !== 1 && kind !== "AUDIO", mids };
}

/** Tells the UI whether a call is going on in a group, and who is in it. */
export async function groupCall(client: Client, params: Record<string, unknown>): Promise<GroupCall> {
  const chatMid = requireString(params, "chatId");
  if (!GROUP_MID.test(chatMid)) throw new Error("這不是群組");
  const { online, video, mids } = await askGroupCall(client, chatMid);
  return { online, video, members: await requireSetup().lookup(client, mids) };
}

async function joinGroup(client: Client, call: Call): Promise<void> {
  const chatMid = call.state.peer;
  const { times } = requireSetup();
  const getRoute = async () => {
    const { online, video, mids } = await askGroupCall(client, chatMid);
    log(`群組通話：${online ? `進行中，${video ? "視訊" : "語音"}，${mids.length} 人` : "還沒有人開始"}`);
    if (video) throw new Refusal("這個群組正在視訊通話，這裡還不能加入，請用手機加入。");
    return client.call.acquireGroupRoute({
      chatMid,
      mediaType: "AUDIO",
      isInitialHost: !online,
      capabilities: ["AUDIO", "VIDEO"],
    });
  };
  const joined = await reach(
    call,
    () => within(getRoute(), times.route, "LINE 沒有回應"),
    (transport) => transport.joinGroupDetailed({ roomId: chatMid }),
  );
  if (!joined.mediaReady) throw new Error("沒辦法建立聲音連線");
  const streams = streamsOf(joined.peerAnswerOffer?.media ?? []);
  if (!streams) log("LINE 沒有說明聲音的編號，不回報收到的封包");
  call.groupSound = new GroupSound({
    socket: latestSocket()!,
    server: call.server!,
    streams,
    send: ({ payload, marker, extension, step }) => {
      setRtpHeader(payload, { marker, extension });
      transmit(call, payload, step);
    },
  });
  call.over.promise.then(() => call.groupSound!.close());
  activate(client, call);
  followMembers(client, call).catch((error) => log("參加者名單停了：", errorMessage(error)));
}

/** The ids that LINE's server has given to what it sends here. */
function streamsOf(media: { name?: string; rtpPort?: number; raw: Uint8Array }[]): Streams | undefined {
  const find = (name: string) => media.find((m) => m.name === name);
  const [audio, data] = [find("A"), find("D")];
  // Field 2 is about the connection; there, field 12 holds this side's id as a receiver.
  const path = audio && protoField(audio.raw, 2);
  const pair = path instanceof Uint8Array ? protoField(path, 12) : undefined;
  const receiver = pair instanceof Uint8Array ? protoField(pair, 2) : undefined;
  if (typeof receiver !== "number" || !audio?.rtpPort || !data?.rtpPort) return undefined;
  return { receiver, audio: audio.rtpPort, data: data.rtpPort };
}

/** The first value of a field in a protobuf message. */
function protoField(message: Uint8Array, wanted: number): Uint8Array | number | undefined {
  let at = 0;
  const varint = () => {
    let value = 0;
    for (let scale = 1; at < message.length; scale *= 128) {
      const byte = message[at++];
      value += (byte & 127) * scale;
      if (byte < 128) break;
    }
    return value;
  };
  while (at < message.length) {
    const key = varint();
    let value: Uint8Array | number | undefined;
    switch (key & 7) {
      case 0:
        value = varint();
        break;
      case 2: {
        const length = varint();
        value = message.subarray(at, at += length);
        break;
      }
      default:
        return undefined;
    }
    if (key >>> 3 === wanted) return value;
  }
}

/** Keeps the list of who is in a group's call up to date. */
async function followMembers(client: Client, call: Call): Promise<void> {
  const { lookup, times } = requireSetup();
  while (call.state.phase === "active") {
    try {
      const { mids } = await askGroupCall(client, call.state.peer);
      const members = await lookup(client, mids);
      const changed = JSON.stringify(members) !== JSON.stringify(call.state.members);
      if (changed && members.length && call.state.phase === "active") {
        call.state.members = members;
        emit("call.state", call.state);
      }
    } catch (error) {
      log("查不到群組通話有誰：", errorMessage(error));
    }
    await within(call.over.promise, times.members, "").catch(() => {});
  }
}

/** LINE's server has ended the connection to a group's call: with it, or while it goes on. */
async function leftGroup(client: Client, call: Call, code: unknown): Promise<void> {
  const goesOn = await within(askGroupCall(client, call.state.peer), 3_000, "").then(({ online }) => online, () => false);
  await finish(call, goesOn ? `LINE 中斷了你的連線（代碼 ${code ?? "無"}），可以再加入一次。` : "群組通話結束了。");
}

// ---------- Calls that come in ----------

/** LINE has sent this JSON with TRUE, FALSE and NULL in capitals, which JSON.parse refuses. */
function plainJson(text: string): string {
  return text.replace(/"(?:[^"\\]|\\.)*"|\b(?:TRUE|FALSE|NULL)\b/g, (part) => part[0] === '"' ? part : part.toLowerCase());
}

function detailsOf(op: Operation): Record<string, unknown> {
  try {
    const details = JSON.parse(plainJson(String(op.param3 ?? "")));
    if (typeof details.vc === "string") details.vc = plainJson(details.vc);
    return details;
  } catch {
    return {};
  }
}

async function reportMissed(client: Client, peer: string, why: MissedCall["why"], group?: string): Promise<void> {
  const [person] = await requireSetup().lookup(client, [peer]).catch(() => []);
  emit("call.missed", { peer, name: person?.name, picture: person?.picture, why, group } satisfies MissedCall);
}

/** Remembers a call by LINE's id for it; false if it was announced before. */
function firstTime(lineId: string): boolean {
  if (seen.includes(lineId)) return false;
  seen = [...seen.slice(-49), lineId];
  return true;
}

async function receiveCall(client: Client, op: Operation): Promise<void> {
  const details = detailsOf(op);
  const me = requireSetup().me(client);
  const incoming = parseIncomingAudioCall({ ...op, param3: JSON.stringify(details) }, me);
  const age = Date.now() - Number(op.createdTime);
  if (!incoming) {
    log(`收到這裡不能接的來電：種類 ${details.k}，欄位 ${Object.keys(details).join(",") || "無"}`);
    const lineId = String(details.vs || op.param2 || op.createdTime);
    // LINE does not document these: who is calling and in which group could be anywhere.
    const mids = JSON.stringify([op.param1, op.param2, details]).match(/\b[ucr][0-9a-f]{32}\b/g) ?? [];
    const group = mids.find((mid) => GROUP_MID.test(mid));
    const from = mids.find((mid) => USER_MID.test(mid) && mid !== me) ?? group;
    if (from && age < FRESH_MS && firstTime(lineId)) await reportMissed(client, from, "unsupported", group);
    return;
  }
  if (!firstTime(incoming.callId)) return;
  log(`收到來電（${Math.round(age / 1000)} 秒前）`);
  if (age > ANNOUNCEMENT_MS) return;
  if (current) {
    if (age < FRESH_MS) await reportMissed(client, incoming.callerMid, "busy");
    return;
  }

  const call = newCall(client, { peer: incoming.callerMid, outgoing: false }, incoming.callId);
  const { device, appVersion, systemName, systemVersion } = client.base.deviceDetails;
  const identity = {
    deviceId: requireSetup().deviceId(),
    userAgent: {
      osName: systemName,
      osVersion: systemVersion,
      deviceName: "Android",
      appReleaseInfo: [device, appVersion, systemName, systemVersion].join("\t"),
    },
  };
  const known = identify(client, call).catch((error) => log("查不到來電者的名稱：", errorMessage(error)));
  try {
    // Asks LINE's call server whether the call is still on, so that nothing rings for one that
    // is over or that could not be answered here anyway.
    await reach(
      call,
      () => Promise.resolve(incoming.route),
      (transport) => transport.verifyIncomingDetailed(incoming, identity),
    );
  } catch (error) {
    if (error instanceof CallOver) return;
    log(`來電接不了：${errorMessage(error)}`);
    finish(call, undefined, true);
    if (age < FRESH_MS && !released(error)) {
      const video = /unsupported/.test(errorMessage(error));
      await reportMissed(client, incoming.callerMid, video ? "unsupported" : "failed");
    }
    return;
  }
  // A name that takes long to look up follows later.
  await within(known, 700, "").catch(() => {});
  if (call.state.phase === "ended") return;
  enter(call, "incoming");
  run(call, answerWhenAsked(client, call));
}

async function answerWhenAsked(client: Client, call: Call): Promise<void> {
  const transport = call.transport!;
  const { times } = requireSetup();
  const timer = setTimeout(() => finish(call, undefined, true), times.ring);
  try {
    await step(call, Promise.race([
      call.answered.promise,
      // The caller gave up, or another device answered.
      transport.ended.then(() => {
        if (call.state.phase === "incoming") finish(call, undefined, true);
      }),
    ]));
  } finally {
    clearTimeout(timer);
  }
  if ((call.state.phase as CallPhase) === "ended") return;
  enter(call, "connecting");
  call.options.timeoutMs = times.connect;
  await step(call, transport.acceptIncomingDetailed());
  activate(client, call);
}

/** LINE took a call back; what the parameters hold is not documented, so any mention counts. */
function callCancelled(op: Operation): void {
  const params = [op.param1, op.param2, op.param3].map((value) => String(value ?? ""));
  const call = current;
  const mine = !!call && params.some((p) => p.includes(call.lineId ?? call.state.peer) || p.includes(call.state.peer));
  log(`來電被取消：${params.map((p) => (USER_MID.test(p) ? "帳號" : p ? `文字(${p.length})` : "空")).join("、")}，${mine ? "是" : "不是"}這一通`);
  if (call && mine && call.state.phase === "incoming") finish(call, undefined, true);
}

/** Handles LINE's announcements about calls; false for any other operation. */
export async function handleCallOperation(client: Client, op: Operation): Promise<boolean> {
  const type = String(op.type);
  if (type === "NOTIFIED_RECEIVED_CALL") await receiveCall(client, op);
  else if (type === "CANCEL_CALL") callCancelled(op);
  else return false;
  return true;
}

function requireCall(params: Record<string, unknown>): Call | null {
  return current?.state.id === requireString(params, "id") ? current : null;
}

export function answerCall(params: Record<string, unknown>): { ok: true } {
  const call = requireCall(params);
  if (!call || call.state.outgoing) throw new Error(TOO_LATE);
  call.answered.resolve();
  return { ok: true };
}

/** Hangs up, gives up calling, or declines, whichever fits. */
export function hangUp(params: Record<string, unknown>): { ok: true } {
  const call = requireCall(params);
  if (call) finish(call);
  return { ok: true };
}

/**
 * Hangs up before the app closes or logs out. A call that is only ringing here is left alone, so
 * it goes on ringing on the phone.
 */
export async function endCalls(): Promise<void> {
  const call = current;
  if (!call) return;
  const ringing = call.state.phase === "incoming";
  const done = finish(call, undefined, ringing);
  if (!ringing) await within(done, 500, "").catch(() => {});
}

// ---------- Sound ----------

function activate(client: Client, call: Call): void {
  const transport = call.transport!;
  enter(call, "active");
  call.lastPacketAt = Date.now();
  const { lost } = requireSetup().times;
  const timer = setInterval(() => {
    if (Date.now() - call.lastPacketAt > lost) finish(call, "連線中斷了。");
  }, lost / 20);
  call.over.promise.then(() => clearInterval(timer));
  transport.ended.then((reason) => {
    if (reason.by === "local") return finish(call, "連線中斷了。");
    if (call.state.group) return leftGroup(client, call, reason.relCode);
    // A person hanging up is named as one of the two sides; anything else is a problem.
    const byPerson = /^(initiator|responder)$/i.test(reason.releaser ?? "");
    return finish(call, byPerson ? undefined : `LINE 中斷了通話（代碼 ${reason.relCode ?? "無"}）。`);
  });
  passSound(call, transport).catch((error) => log("接收聲音時出錯：", errorMessage(error)));
}

/** Passes the other side's sound on to the UI. */
async function passSound(call: Call, transport: PlanetTransport): Promise<void> {
  const { counts, state } = call;
  // RTP timestamps are 32 bits and start anywhere: count from the first packet, without a limit.
  let timestamp: number | undefined;
  let at = 0;
  for await (const payload of transport.receive()) {
    const header = rtpHeaderOf(payload);
    // They are made from other packets, and hold no sound of their own.
    if (header?.payloadType === REPAIR_TYPE) {
      counts.repairs++;
      continue;
    }
    const sound = unpackSound(payload);
    if (!sound) counts.unreadable++;
    // Enough to see what LINE sends, but nothing of what is said.
    if (++counts.received <= (state.group ? 5 : 1) || (!sound && counts.unreadable <= 3)) {
      log(
        `${sound ? "聲音封包" : "看不懂的封包"}：類型 ${header?.payloadType}，標頭 ${header?.extension?.toHex() || "無"}，` +
          `開頭 ${payload.subarray(0, 3).toHex()}，${payload.length} 位元組，${sound?.frames.length ?? 0} 個音框`,
      );
    }
    if (!header) continue;
    at += timestamp === undefined ? 0 : (header.timestamp - timestamp) | 0;
    timestamp = header.timestamp;
    if (!sound) continue;
    const frames = sound.frames.map(({ packet }) => packet.toBase64());
    emit("call.audio", { id: state.id, at, frames } satisfies CallSound);
  }
}

/** Reads what the UI sends 50 times a second; null for anything that does not make sense. */
function pieceFrom({ n, data, voice, level }: Record<string, unknown>): Piece | null {
  if (!Number.isSafeInteger(n) || typeof data !== "string" || !Number.isFinite(level)) return null;
  try {
    const packet = Uint8Array.fromBase64(data);
    return isSingleFrame(packet) ? { n: n as number, packet, voice: voice === true, level: level as number } : null;
  } catch {
    return null;
  }
}

/**
 * Sends 20 ms of sound to the other side. `n` counts the pieces recorded, so that a gap in the
 * recording stays a gap for the listener. Anything that does not fit the current call is dropped:
 * nobody waits for an answer to this.
 */
export function sendSound(params: Record<string, unknown>): void {
  const call = current;
  if (call?.state.phase !== "active" || params.id !== call.state.id) return;
  const piece = pieceFrom(params);
  if (!piece) return;
  const step = call.sentPiece === undefined ? 1 : piece.n - call.sentPiece;
  if (step < 1) return;
  call.sentPiece = piece.n;
  if (call.groupSound) return call.groupSound.say(piece);
  // The other side may leave out what is marked as having no voice, so either opinion counts.
  const voice = piece.voice || encoderHeardVoice(piece.packet);
  const payload = packSound({ stretch: 0, silence: false, frames: [{ packet: piece.packet, voice }] });
  transmit(call, payload, PIECE_SAMPLES * step);
}

function transmit(call: Call, payload: Uint8Array, timestampStep: number): void {
  call.transport!.send(payload, { timestampStep }).then(
    () => call.counts.sent++,
    () => call.counts.sendFailed++,
  );
}
