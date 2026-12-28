// Telling talking from noise (src/voice.ts). Run: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { loudness, VoiceDetector } from "../src/voice.ts";

const seconds = (n) => Math.round(n * 50);
const near = (level) => level + (Math.random() - 0.5) * 4;

/** How many of the pieces count as talking. */
function talking(detector, pieces, level) {
  let count = 0;
  for (let i = 0; i < pieces; i++) if (detector.hear(level(i))) count++;
  return count;
}

test("音量：滿格的正弦波是 -3 分貝，沒有聲音是 -127", () => {
  const sine = Float32Array.from({ length: 960 }, (_, i) => Math.sin((2 * Math.PI * 1000 * i) / 48000));
  assert.ok(Math.abs(loudness(sine) + 3.01) < 0.01);
  assert.ok(Math.abs(loudness(sine.map((s) => s / 100)) + 43.01) < 0.01);
  assert.equal(loudness(new Float32Array(960)), -127);
});

test("說話：馬上聽出來，停下來 0.3 秒後才算說完", () => {
  const detector = new VoiceDetector();
  assert.equal(talking(detector, seconds(3), () => near(-65)), 0);
  assert.equal(detector.hear(-28), true);
  // Words have quiet moments in them.
  assert.equal(talking(detector, seconds(10), (i) => (i % 25 < 12 ? near(-25) : near(-62))), seconds(10));
  assert.ok(talking(detector, seconds(2), () => near(-65)) <= 15);
});

test("一打開麥克風就說話，也聽得出來", () => {
  const detector = new VoiceDetector();
  // Nothing at all while the microphone starts.
  assert.equal(talking(detector, 10, () => -127), 0);
  assert.equal(talking(detector, seconds(2), () => near(-24)), seconds(2));
});

test("小聲的人在安靜的房間", () => {
  const detector = new VoiceDetector();
  talking(detector, seconds(3), () => near(-78));
  assert.equal(talking(detector, seconds(2), (i) => (i % 10 < 5 ? near(-48) : near(-70))), seconds(2));
});

test("持續的噪音不算說話，蓋過噪音的說話聲才算", () => {
  const detector = new VoiceDetector();
  // A fan that goes on while it is quiet: it may count at first, until the noise is known.
  talking(detector, seconds(2), () => near(-70));
  talking(detector, seconds(12), () => near(-46));
  assert.equal(talking(detector, seconds(20), () => near(-46)), 0);
  assert.equal(talking(detector, seconds(1), () => near(-26)), seconds(1));
});

test("靜音再打開，不會把之前的噪音當成說話", () => {
  const detector = new VoiceDetector();
  talking(detector, seconds(5), () => near(-52));
  assert.equal(talking(detector, seconds(30), () => -127), 0);
  assert.equal(talking(detector, seconds(5), () => near(-52)), 0);
});

test("很吵的地方，說話一定送得出去", () => {
  const detector = new VoiceDetector();
  talking(detector, seconds(20), () => near(-38));
  assert.equal(talking(detector, seconds(3), () => near(-30)), seconds(3));
});
