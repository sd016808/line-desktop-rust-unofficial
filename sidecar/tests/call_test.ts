// Calls, with linejs's real transport talking to a stand-in for LINE's call server (relay.ts).

import type { Client } from "@evex/linejs";
import type { Operation } from "@evex-dev/linejs-types";
import assert from "node:assert/strict";
import * as calls from "../src/call.ts";
import type { CallPhase, CallSetup, CallSound, CallState, MissedCall } from "../src/call.ts";
import { readFeedback } from "../src/feedback.ts";
import { GROUP, Relay, wouldPlay } from "./relay.ts";

const ME = `u${"a".repeat(32)}`;
const FRIEND = `u${"1".repeat(32)}`;
const OTHER = `u${"2".repeat(32)}`;
const FAMILY = `c${"3".repeat(32)}`;
const NAMES: Record<string, string> = { [ME]: "我", [FRIEND]: "小明", [OTHER]: "小華", [FAMILY]: "家人" };

/** What the UI would get. */
let events: Array<{ event: string; data: unknown }> = [];
Deno.stdout.writeSync = (bytes) => {
  events.push(JSON.parse(new TextDecoder().decode(bytes)));
  return bytes.length;
};
// The log is of no interest here.
Deno.stderr.writeSync = (bytes) => bytes.length;

const of = <T>(event: string) => events.filter((e) => e.event === event).map((e) => e.data as T);
const phases = () => of<CallState>("call.state").map((state) => state.phase);

async function until<T>(what: string, find: () => T | undefined | false): Promise<T> {
  for (const end = Date.now() + 3_000; Date.now() < end;) {
    const found = find();
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`一直沒有等到：${what}（階段：${phases().join("、")}）`);
}
const reached = (phase: CallPhase) =>
  until(phase, () => of<CallState>("call.state").find((state) => state.phase === phase));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Scene {
  relay: Relay;
  client: Client;
  /** LINE tells the app about something. */
  announce: (op: unknown) => Promise<boolean>;
}

function scene(name: string, run: (scene: Scene) => Promise<void>, times: CallSetup["times"] = {}): void {
  Deno.test(`通話：${name}`, async () => {
    events = [];
    const relay = await Relay.start();
    calls.setUpCalls({
      me: () => ME,
      lookup: (_client, mids) => Promise.resolve(mids.map((mid) => ({ mid, name: NAMES[mid] }))),
      deviceId: () => new Uint8Array(32).fill(7).toBase64(),
      times,
    });
    const client = {
      base: {
        deviceDetails: {
          device: "ANDROIDSECONDARY",
          appVersion: "26.6.2",
          systemName: "Android OS",
          systemVersion: "16",
        },
      },
      call: {
        acquireRoute: ({ to }: { to: string }) => Promise.resolve(relay.route(to)),
        getGroupCall: () => Promise.resolve(relay.groupCall),
        acquireGroupRoute: (request: Record<string, unknown>) => Promise.resolve(relay.groupRoute(request)),
      },
    } as unknown as Client;
    try {
      await run({ relay, client, announce: (op) => calls.handleCallOperation(client, op as Operation) });
    } finally {
      await calls.endCalls();
      await relay.stop();
    }
  });
}

/** Two 20 ms frames in one packet, the way LINE's apps send them. */
const pair = (a: number, b: number) => Uint8Array.from([0x10, 0x7b, 0x82, 3, a, a, a, b, b, b, b]);
const frameA = (a: number) => Uint8Array.from([0x78, a, a, a]).toBase64();
const frameB = (b: number) => Uint8Array.from([0x78, b, b, b, b]).toBase64();
const recorded = (n: number) => Uint8Array.from([0x78, n, n]);
/** The microphone picks something up. */
const say = (id: string, n: number, voice = true, level = voice ? -25 : -60) =>
  calls.sendSound({ id, n, data: recorded(n).toBase64(), voice, level });

scene("打出去，對方接聽，聲音雙向，對方掛斷", async ({ relay, client }) => {
  const { id } = calls.startCall(client, { chatId: FRIEND });
  await reached("ringing");
  assert.throws(() => calls.startCall(client, { chatId: OTHER }), /已經在通話中/);
  await relay.answer();
  await reached("active");
  await relay.until("回覆接聽", () => relay.messages.includes("conn_rsp"));

  // The third packet is lost, and the numbers start over on the way.
  await relay.sendSound(pair(1, 2), { seq: 65_534, timestamp: 0xffff_ff00 });
  await relay.sendSound(pair(3, 4), { seq: 65_535, timestamp: (0xffff_ff00 + 1920) >>> 0 });
  await relay.sendSound(pair(5, 6), { seq: 1, timestamp: (0xffff_ff00 + 5760) >>> 0 });
  await until("三段聲音", () => of("call.audio").length === 3);
  assert.deepEqual(of<CallSound>("call.audio"), [
    { id, at: 0, frames: [frameA(1), frameB(2)] },
    { id, at: 1920, frames: [frameA(3), frameB(4)] },
    { id, at: 5760, frames: [frameA(5), frameB(6)] },
  ]);

  // Frame 9 was not recorded; 8 comes a second time; another call's sound does not belong here.
  for (const n of [7, 8, 8]) say(id, n);
  say(id, 10, false);
  say("other", 11);
  calls.sendSound({ id, n: 11, data: "不是聲音", voice: true, level: -20 });
  calls.sendSound({ id, n: 11, data: Uint8Array.of(0x7b, 2, 1, 1).toBase64(), voice: true, level: -20 });
  calls.sendSound({ id, n: 11, data: recorded(11).toBase64(), voice: true });
  await relay.until("三段聲音", () => relay.sounds.length === 3);
  // The lowest bit of the first byte of Opus says that there is a voice.
  assert.deepEqual(relay.sounds.map((s) => [...s.payload]), [[0, 0x79, 7, 7], [0, 0x79, 8, 8], [0, 0x78, 10, 10]]);
  const [first, second, third] = relay.sounds;
  assert.equal(first.payloadType, 96);
  assert.equal((second.seq - first.seq) & 0xffff, 1);
  assert.equal((third.seq - second.seq) & 0xffff, 1);
  assert.equal(second.timestamp - first.timestamp, 960);
  assert.equal(third.timestamp - second.timestamp, 1920);

  await relay.release("responder");
  assert.equal((await reached("ended")).message, undefined);
  await relay.until("回覆掛斷", () => relay.messages.includes("rel_rsp"));
  assert.deepEqual(relay.releases, []);
  assert.deepEqual([...new Set(phases())], ["calling", "ringing", "active", "ended"]);
  assert.equal(of<CallState>("call.state").at(-1)?.name, "小明");
});

scene("這邊掛斷，會告訴對方", async ({ relay, client }) => {
  const { id } = calls.startCall(client, { chatId: FRIEND });
  await reached("ringing");
  await relay.answer();
  await reached("active");
  calls.hangUp({ id });
  assert.equal((await reached("ended")).message, undefined);
  await relay.until("掛斷", () => relay.releases.length === 1);
  assert.equal(relay.releases[0].releaser, "initiator");
  // Hanging up twice does no harm.
  assert.deepEqual(calls.hangUp({ id }), { ok: true });
});

scene("響鈴時取消，會告訴對方", async ({ relay, client }) => {
  const { id } = calls.startCall(client, { chatId: FRIEND });
  await reached("ringing");
  calls.hangUp({ id });
  await reached("ended");
  await relay.until("取消", () => relay.releases.length === 1);
});

scene("對方拒接", async ({ relay, client }) => {
  calls.startCall(client, { chatId: FRIEND });
  await reached("ringing");
  await relay.release("responder", 3);
  assert.match((await reached("ended")).message!, /拒接/);
  assert.deepEqual(relay.releases, []);
});

scene("沒有人接", async ({ relay, client }) => {
  relay.setupReply = { result: 0 };
  calls.startCall(client, { chatId: FRIEND });
  await reached("ringing");
  assert.equal((await reached("ended")).message, "對方沒有接聽。");
  await relay.until("取消", () => relay.releases.length === 1);
}, { ring: 100 });

scene("第一個請求在路上遺失，再試一次就通", async ({ relay, client }) => {
  relay.dropRequests = 1;
  calls.startCall(client, { chatId: FRIEND });
  await reached("ringing");
  await relay.answer();
  await reached("active");
  assert.deepEqual(relay.messages.filter((m) => m === "setup_req").length, 1);
}, { reply: 150 });

scene("連不上通話伺服器", async ({ relay, client }) => {
  relay.dropRequests = 99;
  calls.startCall(client, { chatId: FRIEND });
  assert.match((await reached("ended")).message!, /連不上 LINE 的通話伺服器/);
}, { reply: 100 });

scene("LINE 沒有接通或不讓打", async ({ relay, client }) => {
  relay.setupReply = { result: 1, relCode: 404 };
  calls.startCall(client, { chatId: FRIEND });
  assert.match((await reached("ended")).message!, /代碼 404/);
  events = [];
  client.call.acquireRoute = () => Promise.reject(new Error("INVALID_STATE: route"));
  calls.startCall(client, { chatId: FRIEND });
  assert.match((await reached("ended")).message!, /不是好友/);
  assert.throws(() => calls.startCall(client, { chatId: ME }), /只能打給好友/);
  assert.throws(() => calls.startCall(client, { chatId: `x${"1".repeat(32)}` }), /只能打給好友/);
});

scene("LINE 還沒回應就取消", async ({ relay, client }) => {
  const route = Promise.withResolvers<ReturnType<Relay["route"]>>();
  client.call.acquireRoute = (() => route.promise) as unknown as Client["call"]["acquireRoute"];
  const { id } = calls.startCall(client, { chatId: FRIEND });
  calls.hangUp({ id });
  await reached("ended");
  route.resolve(relay.route(FRIEND));
  await pause(50);
  assert.deepEqual(relay.messages, []);
  assert.deepEqual([...new Set(phases())], ["calling", "ended"]);
});

scene("有人打來，接聽，聲音雙向，這邊掛斷", async ({ relay, announce }) => {
  const op = relay.announcement(FRIEND, "call-1");
  assert.equal(await announce(op), true);
  const { id, name, outgoing } = await reached("incoming");
  assert.deepEqual([name, outgoing], ["小明", false]);
  // LINE repeats itself, which must not ring again.
  await announce(op);
  assert.equal(phases().filter((phase) => phase === "incoming").length, 1);

  calls.answerCall({ id });
  await reached("active");
  await relay.sendSound(pair(1, 2), { seq: 5, timestamp: 0 });
  await until("聲音", () => of("call.audio").length === 1);
  say(id, 1);
  await relay.until("聲音", () => relay.sounds.length === 1);
  calls.hangUp({ id });
  await reached("ended");
  await relay.until("掛斷", () => relay.releases.length === 1);
  assert.equal(relay.releases[0].releaser, "responder");
  assert.deepEqual([...new Set(phases())], ["incoming", "connecting", "active", "ended"]);
  assert.throws(() => calls.answerCall({ id }), /已經結束/);
});

scene("有人打來，這邊拒接，會告訴對方", async ({ relay, announce }) => {
  await announce(relay.announcement(FRIEND, "call-2"));
  const { id } = await reached("incoming");
  calls.hangUp({ id });
  await reached("ended");
  await relay.until("拒接", () => relay.releases.length === 1);
});

scene("對方不等了（或在手機上接了）：停止響鈴，不送出拒接", async ({ relay, announce }) => {
  await announce(relay.announcement(FRIEND, "call-3"));
  await reached("incoming");
  await relay.release("initiator", 2);
  await reached("ended");
  await relay.until("回覆", () => relay.messages.includes("rel_rsp"));
  assert.deepEqual(relay.releases, []);
});

scene("一直沒接：停止響鈴，不送出拒接", async ({ relay, announce }) => {
  await announce(relay.announcement(FRIEND, "call-4"));
  await reached("incoming");
  await reached("ended");
  await pause(50);
  assert.deepEqual(relay.releases, []);
  // Ends the test's connection.
  await relay.release("initiator");
  await relay.until("回覆", () => relay.messages.includes("rel_rsp"));
}, { ring: 100 });

scene("LINE 取消來電、程式關閉：停止響鈴，不送出拒接", async ({ relay, announce }) => {
  await announce(relay.announcement(FRIEND, "call-5"));
  await reached("incoming");
  await announce({ type: "CANCEL_CALL", param1: OTHER, param2: "call-other", param3: "" });
  assert.deepEqual(phases(), ["incoming"]);
  await announce({ type: "CANCEL_CALL", param1: FRIEND, param2: "call-5", param3: "" });
  await reached("ended");
  await relay.release("initiator");
  await relay.until("回覆", () => relay.messages.includes("rel_rsp"));

  events = [];
  await announce(relay.announcement(FRIEND, "call-6"));
  await reached("incoming");
  await calls.endCalls();
  await reached("ended");
  await pause(50);
  assert.deepEqual(relay.releases, []);
  await relay.release("initiator");
  await relay.until("回覆", () => relay.messages.filter((m) => m === "rel_rsp").length === 2);
});

scene("程式關閉時，通話中的電話會掛斷", async ({ relay, client }) => {
  calls.startCall(client, { chatId: FRIEND });
  await reached("ringing");
  await relay.answer();
  await reached("active");
  await calls.endCalls();
  await relay.until("掛斷", () => relay.releases.length === 1);
});

scene("接聽後對方的手機沒有回應", async ({ relay, announce }) => {
  relay.completes = false;
  await announce(relay.announcement(FRIEND, "call-7"));
  const { id } = await reached("incoming");
  calls.answerCall({ id });
  assert.match((await reached("ended")).message!, /沒有接通/);
}, { connect: 150 });

scene("通話中有別人打來：只通知，不碰那通電話", async ({ relay, client, announce }) => {
  calls.startCall(client, { chatId: FRIEND });
  await reached("ringing");
  const before = relay.messages.length;
  await announce(relay.announcement(OTHER, "call-8"));
  assert.deepEqual(of<MissedCall>("call.missed"), [{ peer: OTHER, name: "小華", why: "busy" }]);
  assert.deepEqual(relay.messages.slice(before).filter((m) => m !== "keepalive"), []);
});

scene("視訊通話、已經結束的來電：不響鈴，說一聲", async ({ relay, announce }) => {
  await announce(relay.announcement(FRIEND, "call-9", { k: "CV" }));
  await announce(relay.announcement(FRIEND, "call-9", { k: "CV" }));
  relay.offerVideo = true;
  await announce(relay.announcement(FRIEND, "call-10"));
  relay.offerVideo = false;
  relay.verifyResult = 1;
  await announce(relay.announcement(FRIEND, "call-11"));
  assert.deepEqual(of<MissedCall>("call.missed").map((m) => m.why), ["unsupported", "unsupported", "failed"]);
  assert.deepEqual(phases(), []);
  assert.deepEqual(relay.releases, []);
});

scene("被邀請加入群組通話：說是哪個群組", async ({ relay, announce }) => {
  const invitation = relay.announcement(FRIEND, "call-30", { k: "GA", gid: FAMILY });
  await announce(invitation);
  await announce(invitation);
  await announce({ ...relay.announcement(FAMILY, "call-31", { k: "GV" }), param2: ME });
  assert.deepEqual(of<MissedCall>("call.missed"), [
    { peer: FRIEND, name: "小明", why: "unsupported", group: FAMILY },
    { peer: FAMILY, name: "家人", why: "unsupported", group: FAMILY },
  ]);
  assert.deepEqual([relay.messages, phases()], [[], []]);
});

scene("很久以前的來電通知：不理會", async ({ relay, announce }) => {
  await announce({ ...relay.announcement(FRIEND, "call-12"), createdTime: Date.now() - 3_600_000 });
  assert.deepEqual([events, relay.messages], [[], []]);
});

scene("LINE 用大寫的 TRUE、NULL 寫 JSON，也看得懂", async ({ relay, announce }) => {
  const op = relay.announcement(FRIEND, "call-13", { x: true, y: null, note: "TRUE \"NULL\"" });
  op.param3 = op.param3.replace(":true", ":TRUE").replace(":null", ":NULL");
  assert.throws(() => JSON.parse(op.param3));
  await announce(op);
  const { id } = await reached("incoming");
  calls.hangUp({ id });
});

scene("網路斷了", async ({ relay, client }) => {
  calls.startCall(client, { chatId: FRIEND });
  await reached("ringing");
  await relay.answer();
  await reached("active");
  assert.equal((await reached("ended")).message, "連線中斷了。");
}, { lost: 200 });

// ---------- Groups ----------

scene("開始群組通話：說話時伺服器會播，聽得到大家，離開時不會結束通話", async ({ relay, client }) => {
  const { id, group } = calls.startCall(client, { chatId: FAMILY });
  assert.equal(group, true);
  await reached("active");
  assert.deepEqual(relay.routeRequests, [
    { chatMid: FAMILY, mediaType: "AUDIO", isInitialHost: true, capabilities: ["AUDIO", "VIDEO"] },
  ]);
  await relay.until("登記聲音", () => relay.messages.includes("data_req"));

  // Noise first, then two people's worth of talking, then nothing more is said.
  for (let n = 1; n <= 4; n++) say(id, n, false);
  for (let n = 5; n <= 24; n++) say(id, n);
  for (let n = 25; n <= 80; n++) say(id, n, false, -127);
  await relay.until("聲音與資料", () => relay.sounds.length === 19 && relay.datas.length === 10);
  const { sounds } = relay;
  assert.ok(sounds.every((s, i) => s.ssrc === GROUP.audioUp && s.payloadType === 96 && (!i || ((s.seq - sounds[i - 1].seq) & 0xffff) === 1)));
  assert.ok(relay.datas.every((s) => s.ssrc === GROUP.dataUp));
  // Two packets of noise, ten of talking, five of silence, and two signs of life.
  assert.deepEqual(sounds.map(wouldPlay), [...Array(2).fill(false), ...Array(10).fill(true), ...Array(7).fill(false)]);
  assert.deepEqual(sounds.map((s) => s.payload[0]), [0, 0, ...Array(14).fill(0x10), 0x18, 0x18, 0x18]);
  assert.deepEqual(sounds.map((s) => s.marker), sounds.map((_, i) => i === 2));
  assert.deepEqual(
    sounds.map((s, i) => (i ? (s.timestamp - sounds[i - 1].timestamp) / 960 : 0)),
    [0, ...Array(16).fill(2), 22, 21],
  );
  assert.equal(sounds[2].payload.toHex(), "107b0205050606");

  await relay.sendSound(pair(1, 2), { seq: 9, timestamp: 100 });
  // One that only repairs others is not for listening.
  await relay.sendSound(pair(3, 4), { seq: 9, timestamp: 100, payloadType: 127 });
  await relay.sendSound(pair(5, 6), { seq: 10, timestamp: 2020 });
  await until("兩段聲音", () => of("call.audio").length === 2);
  assert.deepEqual(of<CallSound>("call.audio"), [
    { id, at: 0, frames: [frameA(1), frameB(2)] },
    { id, at: 1920, frames: [frameA(5), frameB(6)] },
  ]);

  calls.hangUp({ id });
  await reached("ended");
  await relay.until("離開", () => relay.releases.length === 1);
  assert.deepEqual([relay.releases[0].releaser, relay.releases[0].roomDestroy], ["participant", false]);
  const states = of<CallState>("call.state");
  assert.deepEqual([...new Set(phases())], ["calling", "active", "ended"]);
  assert.deepEqual([states.at(-1)!.name, states.at(-1)!.message], ["家人", undefined]);
});

scene("群組通話：定期告訴伺服器收到什麼，linejs 錄好的那一個不送", async ({ relay, client }) => {
  calls.startCall(client, { chatId: FAMILY });
  const { id } = await reached("active");
  // linejs sends its own after eight packets.
  for (let n = 1; n <= 30; n++) say(id, n);
  await relay.until("聲音", () => relay.sounds.length === 15);
  await pause(250);
  assert.equal(relay.reports.length, 0);

  await relay.sendSound(pair(1, 2), { seq: 100, timestamp: 0 });
  await relay.sendSound(pair(3, 4), { seq: 102, timestamp: 3840 });
  await relay.until("四次回報", () => relay.reports.length === 4);
  const bytes = relay.reports.map((report) => new DataView(report.buffer, report.byteOffset));
  assert.deepEqual(bytes.map((b) => [b.getUint32(4), b.getUint32(8)]), Array(4).fill([GROUP.receiver, GROUP.receiver]));
  assert.deepEqual(bytes.map((b) => b.getUint16(16)), [1, 2, 3, 4]);
  assert.ok(bytes.every((b) => b.getUint16(18) >= 150 && b.getUint16(18) < 400));
  const [first, ...rest] = relay.reports.map(readFeedback);
  const nothing = { arrived: 0, lost: 0 };
  assert.deepEqual(first, [
    { ssrc: GROUP.dataDown, ...nothing },
    { ssrc: GROUP.audioDown, arrived: 2, lost: 1 },
    { ssrc: GROUP.audioDown, ...nothing },
  ]);
  for (const report of rest) assert.ok(report.every(({ arrived }) => arrived === 0));

  // They end with the call.
  calls.hangUp({ id });
  await reached("ended");
  const { length } = relay.reports;
  await pause(450);
  assert.equal(relay.reports.length, length);
});

scene("群組通話：麥克風沒有任何聲音時，還是會讓伺服器知道這邊在", async ({ relay, client }) => {
  calls.startCall(client, { chatId: FAMILY });
  await reached("active");
  await relay.until("兩個安靜的封包", () => relay.sounds.length === 2);
  assert.deepEqual(relay.sounds.map((s) => s.payload.toHex()), ["08f8fffe", "08f8fffe"]);
  assert.deepEqual(relay.sounds.map(wouldPlay), [false, false]);
  const pieces = (relay.sounds[1].timestamp - relay.sounds[0].timestamp) / 960;
  assert.ok(pieces > 34 && pieces < 60, String(pieces));
});

scene("加入進行中的群組通話，看得到有誰；有人離開也會更新", async ({ relay, client }) => {
  relay.groupCall = { online: true, mediaType: "AUDIO", memberMids: [FRIEND, OTHER] };
  assert.deepEqual(await calls.groupCall(client, { chatId: FAMILY }), {
    online: true,
    video: false,
    members: [{ mid: FRIEND, name: "小明" }, { mid: OTHER, name: "小華" }],
  });
  const { id } = calls.startCall(client, { chatId: FAMILY });
  await reached("active");
  assert.equal(relay.routeRequests[0].isInitialHost, false);
  const members = () => of<CallState>("call.state").at(-1)?.members?.map(({ name }) => name).join("、");
  await until("兩人", () => members() === "小明、小華");
  relay.groupCall = { online: true, mediaType: 1, memberMids: [ME, FRIEND] };
  await until("換人", () => members() === "我、小明");
  assert.equal(phases().filter((phase) => phase === "active").length, 3);
  calls.hangUp({ id });
}, { members: 40 });

scene("沒有群組通話、讀不懂的回答", async ({ relay, client }) => {
  const none = { online: false, video: false, members: [] };
  // Some answers come with numbers instead of names.
  relay.groupCall = { 1: true, 4: { 0: FRIEND }, 6: 2 };
  assert.deepEqual(await calls.groupCall(client, { chatId: FAMILY }), {
    online: true,
    video: true,
    members: [{ mid: FRIEND, name: "小明" }],
  });
  relay.groupCall = { online: false, memberMids: [FRIEND], mediaType: "VIDEO" };
  assert.deepEqual(await calls.groupCall(client, { chatId: FAMILY }), none);
  client.call.getGroupCall = () => Promise.reject(Object.assign(new Error("NOT_FOUND"), { type: "RequestError" }));
  assert.deepEqual(await calls.groupCall(client, { chatId: FAMILY }), none);
  client.call.getGroupCall = () => Promise.reject(new TypeError("fetch failed"));
  await assert.rejects(calls.groupCall(client, { chatId: FAMILY }), /fetch failed/);
  await assert.rejects(calls.groupCall(client, { chatId: FRIEND }), /不是群組/);
});

scene("群組正在視訊通話：說明原因，不加入", async ({ relay, client }) => {
  relay.groupCall = { online: true, mediaType: "VIDEO", memberMids: [FRIEND] };
  calls.startCall(client, { chatId: FAMILY });
  assert.match((await reached("ended")).message!, /^這個群組正在視訊通話/);
  assert.deepEqual([relay.messages, relay.routeRequests], [[], []]);
});

scene("LINE 不讓加入群組通話", async ({ relay, client }) => {
  relay.joinReply = { result: 1, relCode: 403 };
  calls.startCall(client, { chatId: FAMILY });
  assert.match((await reached("ended")).message!, /沒有讓你加入群組通話（結果 1，代碼 403）/);
});

scene("加入群組通話的請求在路上遺失：再問一次、再試一次", async ({ relay, client }) => {
  relay.dropRequests = 1;
  calls.startCall(client, { chatId: FAMILY });
  await reached("active");
  assert.equal(relay.routeRequests.length, 2);
  // The sound goes out on the second connection.
  const { id } = of<CallState>("call.state").at(-1)!;
  await relay.sendSound(pair(1, 2), { seq: 1, timestamp: 0 });
  await relay.until("回報", () => relay.reports.length > 0);
  say(id, 1);
  say(id, 2);
  await relay.until("聲音", () => relay.sounds.length === 1);
}, { reply: 150 });

scene("群組通話結束，或只有這邊斷線，說法不一樣", async ({ relay, client }) => {
  relay.groupCall = { online: true, mediaType: "AUDIO", memberMids: [FRIEND] };
  for (const [online, expected] of [[false, /^群組通話結束了。$/], [true, /LINE 中斷了你的連線（代碼 7）/]] as const) {
    events = [];
    calls.startCall(client, { chatId: FAMILY });
    await reached("active");
    relay.groupCall = { ...relay.groupCall, online };
    await relay.release("server", 7);
    assert.match((await reached("ended")).message!, expected);
  }
});

scene("不會同時有兩通：群組通話中有人打來", async ({ relay, client, announce }) => {
  calls.startCall(client, { chatId: FAMILY });
  await reached("active");
  await announce(relay.announcement(FRIEND, "call-20"));
  assert.deepEqual(of<MissedCall>("call.missed"), [{ peer: FRIEND, name: "小明", why: "busy" }]);
  assert.throws(() => calls.startCall(client, { chatId: OTHER }), /已經在通話中/);
});

// Last, because the calls after this one keep using what it found out.
scene("對方的聲音用別種金鑰：下一通自動換對", async ({ relay, client }) => {
  relay.otherKeys = true;
  for (const expected of [0, 25]) {
    events = [];
    const { id } = calls.startCall(client, { chatId: FRIEND });
    await reached("ringing");
    await relay.answer();
    await reached("active");
    for (let i = 0; i < 25; i++) await relay.sendSound(pair(1, 2), { seq: i, timestamp: i * 1920 });
    if (expected) await until("聲音", () => of("call.audio").length === expected);
    else await pause(100);
    assert.equal(of("call.audio").length, expected);
    calls.hangUp({ id });
    await reached("ended");
  }
});
