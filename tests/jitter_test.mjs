// The jitter buffer of public/call-worklet.js, against made-up networks. Run: npm test
import assert from "node:assert/strict";
import { test } from "node:test";

globalThis.AudioWorkletProcessor = class {};
globalThis.registerProcessor = () => {};
const { JitterBuffer } = await import("../public/call-worklet.js");

const FRAME = 960;
const BLOCK = 128;
const ms = (samples) => samples / 48;

/** A voice-like sound: 150 Hz with overtones. */
const voice = (at) =>
  0.3 * Math.sin((2 * Math.PI * 150 * at) / 48000) + 0.15 * Math.sin((2 * Math.PI * 450 * at) / 48000 + 1);

/**
 * Plays `seconds` of sound over a network. `arrival(n)` tells when frame n arrives, in ms after
 * it was recorded; null means it is lost. `drift` is how much faster the listener's clock runs.
 */
function play({ seconds, arrival, sound = voice, drift = 0, first = 0 }) {
  const buffer = new JitterBuffer();
  const frames = [];
  for (let n = 0; n < seconds * 50; n++) {
    const delay = arrival(n);
    if (delay === null) continue;
    // Frames travel in pairs, and never overtake each other.
    const sent = (n - (n % 2) + 2) * 20;
    frames.push({ n, time: Math.max(sent + delay, frames.at(-1)?.time ?? 0) });
  }
  const out = new Float32Array(Math.ceil((seconds * 48000) / BLOCK) * BLOCK);
  const delays = [];
  let waiting = 0;
  for (let i = 0; i < out.length; i += BLOCK) {
    const now = ms(i) * (1 - drift);
    while (waiting < frames.length && frames[waiting].time <= now) {
      const { n } = frames[waiting++];
      buffer.push(first + n * FRAME, Float32Array.from({ length: FRAME }, (_, k) => sound(n * FRAME + k)));
    }
    buffer.pull(out.subarray(i, i + BLOCK));
    if (buffer.next !== null) delays.push(now - ms(buffer.next - first));
  }
  return { out, delays, buffer };
}

/** The largest step between neighbouring samples: a click would stand out. */
const largestStep = (out, from = 0) => {
  let step = 0;
  for (let i = from + 1; i < out.length; i++) step = Math.max(step, Math.abs(out[i] - out[i - 1]));
  return step;
};
const smooth = largestStep(Float32Array.from({ length: 4800 }, (_, i) => voice(i)));
/** The longest stretch without sound, in ms. */
const longestSilence = (out, from) => {
  let longest = 0;
  let run = 0;
  for (let i = from; i < out.length; i++) {
    run = Math.abs(out[i]) < 1e-3 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return ms(longest);
};
/** Repeatable random numbers. */
const random = (seed) => () => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;
  return seed / 2 ** 31;
};

test("平穩的網路：完整重現聲音，延遲短", () => {
  const { out, delays } = play({ seconds: 4, arrival: () => 50 });
  const start = out.findIndex((s) => Math.abs(s) > 0.05);
  // Find the exact delay, then compare sample by sample.
  const delay = Math.round(delays[600] * 48);
  let error = Infinity;
  for (let shift = delay - 400; shift < delay + 400; shift++) {
    let sum = 0;
    for (let i = 48000; i < 52800; i++) sum += (out[i] - voice(i - shift)) ** 2;
    error = Math.min(error, sum / 4800);
  }
  assert.ok(error < 1e-4, `誤差 ${error}`);
  assert.ok(ms(start) < 200, `${ms(start)} ms 後才有聲音`);
  assert.ok(longestSilence(out, start) < 5);
  assert.ok(largestStep(out, start + 480) < smooth * 1.3);
});

test("忽快忽慢的網路：會自己找到夠用的延遲，之後不中斷", () => {
  const next = random(7);
  const { out, delays } = play({ seconds: 20, arrival: () => 40 + 120 * next() ** 2 });
  assert.ok(longestSilence(out, 48000 * 3) < 5, `中斷 ${longestSilence(out, 48000 * 3)} ms`);
  assert.ok(Math.max(...delays.slice(2000)) < 320, `延遲 ${Math.max(...delays.slice(2000))}`);
});

test("遺失一個封包（40 ms）：補上聲音，沒有爆音", () => {
  const { out } = play({ seconds: 4, arrival: (n) => (n === 100 || n === 101 ? null : 50) });
  assert.ok(longestSilence(out, 48000) < 8, `安靜 ${longestSilence(out, 48000)} ms`);
  assert.ok(largestStep(out, 48000) < smooth * 2, `跳動 ${largestStep(out, 48000)}，平常 ${smooth}`);
});

test("斷線一秒再恢復：不會一直慢一秒", () => {
  // Everything from second 5 to 6 arrives at once at second 6.
  const arrival = (n) => 50 + Math.max(0, n >= 250 && n < 300 ? (300 - n) * 20 : 0);
  const { delays, out } = play({ seconds: 20, arrival });
  const at = (second) => delays[Math.floor((second * 48000) / BLOCK) - 40];
  assert.ok(at(8) < 600, `兩秒後延遲 ${at(8)}`);
  assert.ok(at(19) < 260, `之後延遲 ${at(19)}，原本 ${at(4)}`);
  assert.ok(largestStep(out, 48000) < smooth * 2.5, `跳動 ${largestStep(out, 48000)}`);
});

test("斷線後，停頓的地方讓延遲很快變短", () => {
  // Talks for a second, pauses for a second.
  const talk = (at) => (Math.floor(at / 48000) % 2 ? voice(at) * 0.004 : voice(at));
  const arrival = (n) => 50 + Math.max(0, n >= 250 && n < 270 ? (270 - n) * 20 : 0);
  const { delays } = play({ seconds: 16, arrival, sound: talk });
  const at = (second) => delays[Math.floor((second * 48000) / BLOCK) - 40];
  assert.ok(at(6) > at(4) + 200, `剛恢復時 ${at(6)}`);
  assert.ok(at(12) < at(4) + 60, `六秒後 ${at(12)}，原本 ${at(4)}`);
  console.log(`  延遲：原本 ${at(4).toFixed(0)}、剛恢復 ${at(6).toFixed(0)}、之後每秒 ${[7, 8, 9, 10, 11, 12, 13].map((s) => at(s).toFixed(0)).join("、")} ms`);
});

test("兩邊音效卡快慢不同：半小時下來延遲不會愈來愈長或中斷", () => {
  for (const drift of [-0.0005, 0.0005]) {
    // 0.05 %, several times worse than real sound cards, for three minutes.
    const { delays, out } = play({ seconds: 180, arrival: (n) => 50 + (n % 7), drift });
    const late = delays.slice(-7500);
    assert.ok(Math.max(...late) < 260 && Math.min(...late) > 40, `${Math.min(...late)}–${Math.max(...late)}`);
    assert.ok(longestSilence(out, 48000) < 12, `中斷 ${longestSilence(out, 48000)} ms`);
  }
});

test("對方安靜時不送封包：聲音回來時延遲不變", () => {
  const { delays } = play({ seconds: 12, arrival: (n) => (n >= 100 && n < 400 ? null : 50) });
  assert.ok(Math.abs(delays.at(-40) - delays[600]) < 40, `${delays[600]} → ${delays.at(-40)}`);
});

test("對方的時鐘跳到別處：照樣繼續播放", () => {
  const buffer = new JitterBuffer();
  const out = new Float32Array(BLOCK);
  let heard = 0;
  for (const base of [0, 5_000_000, 40]) {
    heard = 0;
    for (let n = 0; n < 50; n++) {
      buffer.push(base + n * FRAME, new Float32Array(FRAME).fill(0.5));
      for (let i = 0; i < 7.5; i++) {
        buffer.pull(out);
        if (out[0] > 0.4) heard++;
      }
    }
    assert.ok(heard > 250, `從 ${base} 開始只聽到 ${heard}`);
  }
});
