// What a group call sends: who is talking, for LINE's server to decide whom to play, and reports
// about what has arrived.

import assert from "node:assert/strict";
import { isFeedback, readFeedback, Reception } from "../src/feedback.ts";
import { unpackSound } from "../src/opus.ts";
import { Speech, type SpeechPacket } from "../src/speech.ts";
import { buildRtp } from "../src/srtp.ts";

const hex = (text: string) => Uint8Array.fromHex(text.replace(/\s/g, ""));

/** Says something piece by piece: "v" is a voice, "." is none; the number of each piece goes on. */
function speaker() {
  const speech = new Speech();
  let n = 100;
  const say = (text: string, level = text.includes("v") ? -20 : -70): SpeechPacket[] =>
    [...text].flatMap((sign) => {
      n++;
      return sign === " " ? [] : speech.add({ n, packet: Uint8Array.of(0x78, n & 0x7f, 1), voice: sign === "v", level });
    });
  return { speech, say };
}

/** A packet in words: stretch, marker, frames, states and loudness. */
function inWords({ payload, marker, extension, step }: SpeechPacket): string {
  const { stretch, silence, frames } = unpackSound(payload)!;
  assert.deepEqual([...extension.subarray(0, 3), ...extension.subarray(5)], [1, 2, 0xc0, 0, 0, 0]);
  const [states, level] = extension.subarray(3, 5);
  assert.equal(states >> 6, frames.length - 1);
  const voices = frames.map((_, i) => ((states >> (4 - 2 * i)) & 3));
  return `${stretch}${marker ? "!" : ""}${silence ? "靜" : ""} ${voices.join("")} -${level} +${step / 960}`;
}

Deno.test("群組說話：兩個一組；開口時換新的一段；停下來之後只偶爾送一個", () => {
  const { say } = speaker();
  const words = (text: string, level?: number) => say(text, level).map(inWords);
  assert.deepEqual(words("...."), ["0 00 -70 +1", "0 00 -70 +2"]);
  assert.deepEqual(words("vvvv"), ["1! 22 -20 +2", "1 22 -20 +2"]);
  // Up to ten pieces without a voice belong to it; then comes the silence.
  assert.deepEqual(words("........."), ["1 00 -70 +2", "1 00 -70 +2", "1 00 -70 +2", "1 00 -70 +2"]);
  assert.deepEqual(words("."), ["1靜 00 -70 +2"]);
  assert.deepEqual(words(".".repeat(20)), []);
  // The last packet held two pieces: 22 after its start.
  assert.deepEqual(words("."), ["1靜 0 -70 +22"]);
  assert.deepEqual(words(".".repeat(42)), ["1靜 0 -70 +21", "1靜 0 -70 +21"]);
  assert.deepEqual(words("....."), []);
  assert.deepEqual(words("vv", -30), ["2! 22 -30 +6"]);
});

Deno.test("群組說話：在一組的中間開口、錄音有缺口，都不會錯位", () => {
  const { say } = speaker();
  const words = (text: string, level?: number) => say(text, level).map(inWords);
  assert.deepEqual(words(".v.v"), ["0 0 -20 +1", "1! 20 -20 +1"]);
  // One piece is waiting for a second one when two are missing.
  assert.deepEqual(words("  v"), ["1 2 -20 +2"]);
  assert.deepEqual(words("v"), ["1 22 -20 +3"]);
});

Deno.test("群組說話：大聲的程度照實說，但有人說話時不會低於伺服器的門檻", () => {
  const { say } = speaker();
  const loudness = (level: number, sign: string) => say(sign.repeat(2), level).at(-1)!.extension[4];
  assert.deepEqual([-3.4, -20.6, -34].map((level) => loudness(level, "v")), [3, 21, 34]);
  assert.deepEqual([-41, -60].map((level) => loudness(level, "v")), [35, 35]);
  assert.deepEqual([-41, -127, -500, 3].map((level) => loudness(level, ".")), [41, 127, 127, 0]);
});

Deno.test("群組說話：說很多段，段落編號會從頭開始", () => {
  const { say } = speaker();
  const stretches: number[] = [];
  for (let i = 0; i < 18; i++) {
    const packets = say("vv" + ".".repeat(10));
    assert.equal(packets.filter(({ marker }) => marker).length, 1);
    stretches.push(unpackSound(packets[0].payload)!.stretch);
  }
  assert.deepEqual(stretches, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 0, 1, 2]);
});

Deno.test("群組說話：麥克風什麼都沒給時，也有東西可以送，之後時間接得上", () => {
  const { speech, say } = speaker();
  assert.equal(inWords(speech.silence(40)), "0靜 0 -127 +1");
  assert.equal(inWords(speech.silence(35)), "0靜 0 -127 +35");
  // The microphone starts, counting from somewhere else.
  assert.deepEqual(say("vv").map(inWords), ["1! 22 -20 +26"]);
  assert.equal(inWords(speech.silence(50)), "1靜 0 -127 +50");
  // Its count has not moved in the meantime: the next piece follows right away.
  assert.deepEqual(say("vvvv").map(inWords), ["2! 22 -20 +1", "2 22 -20 +2"]);
});

// ---------- Reports ----------

const packet = (ssrc: number, seq: number, payloadType = 96) =>
  buildRtp({ payloadType, seq: seq & 0xffff, timestamp: 0, ssrc, payload: new Uint8Array(4) });
const [AUDIO, DATA] = [0x67, 0x7b];
const reception = () => new Reception({ receiver: 0x1a93, audio: AUDIO, data: DATA }, 1000);

Deno.test("回報：和手機送出的一樣（linejs 錄下的那一個）", () => {
  const phone = new Reception({ receiver: 0x1a92, audio: AUDIO, data: DATA }, 0);
  assert.equal(phone.report(158), null);
  phone.received(packet(DATA, 2, 101), 273);
  assert.equal(
    phone.report(358)!.toHex(),
    hex(`8bcd000b 00001a92 00001a92 00000166 0001 00c8
      0000007b 0001 0002 02730000  00000067 0000 0000  00000067 0000 0000`).toHex(),
  );
});

Deno.test("回報：遺失、順序顛倒、重複、太晚到，還有編號從頭開始", () => {
  const app = reception();
  const report = (at: number) => app.report(at)!.toHex().slice(24);
  // 65534 comes, 65535 is lost, 0 comes twice and before 1; 1 takes long.
  app.received(packet(AUDIO, 65_534), 1005);
  app.received(packet(AUDIO, 1), 1150);
  app.received(packet(AUDIO, 0), 1160);
  app.received(packet(AUDIO, 0), 1170);
  app.received(packet(AUDIO, 50, 127), 1199);
  app.received(packet(999, 7), 1199);
  assert.equal(
    report(1200),
    hex(`000000c8 0001 00c8  0000007b 0000 0000
      00000067 0004 fffe  ${"50 01 029b 0a0a"} 0000
      00000067 0001 0032  02c7 0000`).toHex(),
  );
  // Reported as lost, so it is left out now; nothing else has come.
  app.received(packet(AUDIO, 65_535), 1210);
  assert.equal(
    report(1400),
    hex("00000190 0002 00c8  0000007b 0000 0000  00000067 0000 0001  00000067 0000 0032").toHex(),
  );
  // The server starts over somewhere else.
  app.received(packet(AUDIO, 40_000), 1463);
  assert.ok(report(1600).includes("0000006700019c40fc000000"));
});

Deno.test("回報：每個時間都讀得回來，伺服器的回報也看得懂", () => {
  for (const time of [0, 1, 15, 16, 37, 63, 64, 199, 255, 256, 4095, 9000]) {
    const app = reception();
    app.received(packet(AUDIO, 5), 1000 + time);
    app.received(packet(AUDIO, 8), 1000 + time);
    const bytes = app.report(1000 + time + 1)!;
    assert.ok(isFeedback(bytes));
    assert.equal(bytes.length % 4, 0);
    assert.deepEqual(readFeedback(bytes), [
      { ssrc: DATA, arrived: 0, lost: 0 },
      { ssrc: AUDIO, arrived: 2, lost: 2 },
      { ssrc: AUDIO, arrived: 0, lost: 0 },
    ]);
    // The first entry, read the way LINE's apps read it.
    const [a, b] = bytes.subarray(20 + 8 + 8);
    const read = a & 2 ? ((a >> 4) << 8) | b : (a >> 4) | ((a & 8) << 1) | ((a & 4) << 3);
    assert.equal(read, Math.min(time, 4095), String(time));
  }
  assert.ok(!isFeedback(packet(AUDIO, 1)));
  for (let i = 0; i < 5000; i++) readFeedback(crypto.getRandomValues(new Uint8Array(20 + (i % 60))));
});
