// Media encryption and taking LINE's audio packets apart.

import { opusCodecFactory, packetizeNativeGroupOpusPairs } from "@evex/linejs/call";
import assert from "node:assert/strict";
import { encoderHeardVoice, type Frame, isSingleFrame, packSound, unpackSound } from "../src/opus.ts";
import {
  buildRtp,
  deriveSrtpContext,
  parseRtp,
  rtpHeaderOf,
  setRtpHeader,
  srtpDecrypt,
  srtpEncrypt,
} from "../src/srtp.ts";

const hex = (text: string) => Uint8Array.from(text.replace(/\s/g, "").match(/../g) ?? [], (b) => parseInt(b, 16));
// The key of RFC 3711's examples, which libsrtp's own test packet uses too.
const KEYING = hex("e1f97a0d3e018be0d64fa32c06de4139 0ec675ad498afeebb6960b3aabe6");

Deno.test("SRTP：符合 RFC 3711 與 libsrtp 的範例", async () => {
  const ctx = await deriveSrtpContext(KEYING);
  assert.deepEqual(new Uint8Array(ctx.cipherKey), hex("c61e7a93744f39ee10734afe3ff7a087"));
  assert.deepEqual(new Uint8Array(ctx.cipherSalt), hex("30cbbc08863d8c85d49db34a9ae1"));
  assert.deepEqual(new Uint8Array(ctx.authKey), hex("cebe321f6ff7716b6fd4ab49af256a156d38baa4"));
  const plain = hex("800f1234decafbadcafebabe" + "ab".repeat(16));
  const sealed = await srtpEncrypt(ctx, plain);
  assert.deepEqual(sealed, hex("800f1234decafbadcafebabe 4e55dc4ce79978d88ca4d215949d2402 b78d6acc99ea179b8dbb"));
  assert.deepEqual(await srtpDecrypt(await deriveSrtpContext(KEYING), sealed), plain);
});

const packetNumber = (n: number) =>
  buildRtp({ payloadType: 96, seq: n & 0xffff, timestamp: n * 960, ssrc: 102, payload: new Uint8Array([n & 0xff]) });

/** Encrypts packets first..last in order, and returns them by number. */
async function encryptRange(first: number, last: number): Promise<Map<number, Uint8Array>> {
  const ctx = await deriveSrtpContext(KEYING);
  const out = new Map<number, Uint8Array>();
  for (let n = first; n <= last; n++) out.set(n, await srtpEncrypt(ctx, packetNumber(n)));
  return out;
}

Deno.test("SRTP：封包編號歸零之後還解得開，遺失和順序顛倒也一樣", async () => {
  const sent = await encryptRange(65_500, 65_600);
  const ctx = await deriveSrtpContext(KEYING);
  // Around the wrap: a lost packet, two in the wrong order, and one from before it that is late.
  const order = [65_500, 65_530, 65_534, 65_537, 65_535, 65_538, 65_536, 65_599];
  for (const n of order) {
    assert.deepEqual(parseRtp(await srtpDecrypt(ctx, sent.get(n)!)).payload, new Uint8Array([n & 0xff]));
  }
});

Deno.test("SRTP：收到的第一個封包就在歸零之後", async () => {
  const sent = await encryptRange(65_530, 65_545);
  const ctx = await deriveSrtpContext(KEYING);
  await srtpDecrypt(ctx, sent.get(65_540)!);
  await srtpDecrypt(ctx, sent.get(65_541)!);
});

Deno.test("SRTP：拒絕被改過或用別的金鑰加密的封包", async () => {
  const ctx = await deriveSrtpContext(KEYING);
  const sealed = await srtpEncrypt(ctx, packetNumber(1));
  const changed = sealed.slice();
  changed[14] ^= 1;
  await assert.rejects(srtpDecrypt(await deriveSrtpContext(KEYING), changed), /mismatch/);
  await assert.rejects(srtpDecrypt(await deriveSrtpContext(new Uint8Array(30)), sealed), /mismatch/);
  await assert.rejects(srtpDecrypt(ctx, new Uint8Array(20)), /太短/);
});

Deno.test("RTP：延伸標頭與每個聲音封包的標頭", () => {
  const packet = buildRtp({
    payloadType: 96,
    marker: true,
    seq: 7,
    timestamp: 4_000_000_000,
    ssrc: 0xdeadbeef,
    extensionProfile: 0x0240,
    extensionData: new Uint8Array(8),
    payload: new Uint8Array([1, 2, 3]),
  });
  assert.equal(packet[0], 0x90);
  const { payload } = parseRtp(packet);
  assert.deepEqual(payload, new Uint8Array([1, 2, 3]));
  assert.deepEqual(rtpHeaderOf(payload), {
    payloadType: 96,
    marker: true,
    seq: 7,
    timestamp: 4_000_000_000,
    ssrc: 0xdeadbeef,
    extension: new Uint8Array(8),
  });
  // Two sources (CSRC) come before the extension.
  const mixed = parseRtp(hex("9260 0001 00000002 00000003 aaaaaaaa bbbbbbbb 0240 0001 01020304 7711"));
  assert.deepEqual([mixed.extension, mixed.payload], [hex("01020304"), hex("7711")]);
});

Deno.test("RTP：這邊決定的標頭會蓋過 linejs 的", () => {
  const options = { payloadType: 96, seq: 1, timestamp: 2, ssrc: 3, marker: true, extensionProfile: 0x0240 };
  const payload = new Uint8Array([9]);
  setRtpHeader(payload, { marker: false, extension: hex("0102c040 7f000000") });
  const own = parseRtp(buildRtp({ ...options, payload, extensionData: new Uint8Array(4) }));
  assert.deepEqual([own.marker, own.extension], [false, hex("0102c0407f000000")]);
  // Other payloads are left alone.
  const other = parseRtp(buildRtp({ ...options, payload: new Uint8Array([9]), extensionData: new Uint8Array(4) }));
  assert.deepEqual([other.marker, other.extension], [true, new Uint8Array(4)]);
});

/** A payload in words: the frames' packets, with + after those that hold a voice. */
function inWords(payload: string): string | null {
  const sound = unpackSound(hex(payload));
  if (!sound) return null;
  const frames = sound.frames.map(({ packet, voice }) => packet.toHex() + (voice ? "+" : ""));
  return `${sound.stretch}${sound.silence ? "靜" : ""} ${frames.join(" ")}`;
}

Deno.test("聲音封包：拆開", () => {
  const cases: [string, string | null][] = [
    // One frame. The lowest bit says whether it holds a voice.
    ["00 78 11 22", "0 781122"],
    ["10 79 11 22 33 44", "1 7811223344+"],
    ["10 79 11 22 33", "1 78112233+"],
    ["28 78", "2靜 78"],
    ["f1 fd 11", "15 fc11+"],
    // Several of one kind, equally long or not. Hybrid frames say themselves whether there is a voice.
    ["10 7b 02 11 82", "1 7811 7882+"],
    ["10 7b 82 01 91 22 33", "1 7891+ 782233"],
    ["10 7b 83 01 02 11 22 22 33", "1 7811 782222 7833"],
    ["10 7b 01 11 22", "1 781122"],
    // What does not divide evenly is left over.
    ["10 7b 02 11 22 33", "1 7811 7822"],
    ["10 7b 82 fc 00 " + "11".repeat(252) + "22", `1 78${"11".repeat(252)} 7822`],
    // CELT frames have a bit each for that.
    ["18 fb 02 40 11 22", "1靜 f811 f822+"],
    ["10 fb 82 80 01 11 22 33", "1 f811+ f82233"],
    ["10 fb 09 00 80 11 22 33 44 55 66 77 88 99", "1 f811 f822 f833 f844 f855 f866 f877 f888 f899+"],
    // Different kinds: the last one stands for all that follow. Only the CELT ones have bits.
    ["10 7a fb 82 80 01 11 22 33", "1 7811 f82233+"],
    ["10 fa 7b 82 00 02 11 22 b3", "1 f81122 78b3+"],
    ["10 7a fb 03 40 11 22 33", "1 7811 f822 f833+"],
    // Seen in real calls (linejs issue #198), where 6b was taken for a length.
    ["00 7a 6b 82 02 11 22 b3 44", "0 781122 68b344+"],
    // Not enough there, or not allowed.
    ["", null],
    ["00", null],
    ["00 7b", null],
    ["00 7b 00 11", null],
    ["00 7b 42 11 22", null],
    ["00 7b 31 11", null],
    ["00 7a", null],
    ["00 7a 78 02 11 22", null],
    ["00 7b 82", null],
    ["00 7b 82 05 11 22", null],
    ["00 7b 82 fc", null],
    ["00 78 " + "11".repeat(1276), null],
  ];
  for (const [payload, expected] of cases) assert.equal(inWords(payload), expected, payload.slice(0, 40));
  for (let i = 0; i < 20_000; i++) unpackSound(crypto.getRandomValues(new Uint8Array(1 + (i % 40))));
});

Deno.test("聲音封包：組合之後拆開，還是一樣", () => {
  const random = (below: number) => crypto.getRandomValues(new Uint32Array(1))[0] % below;
  const kinds = [0x08, 0x78, 0x7c, 0xf8, 0xfc];
  for (let i = 0; i < 3000; i++) {
    const frames = Array.from({ length: 1 + random(i % 10 ? 2 : 12) }, (): Frame => {
      const packet = crypto.getRandomValues(new Uint8Array(random(3) ? 2 + random(300) : 40));
      packet[0] = kinds[random(kinds.length)];
      return { packet, voice: random(2) === 1 };
    });
    const sound = { stretch: random(16), silence: random(2) === 1, frames };
    const back = unpackSound(packSound(sound))!;
    // With several frames, those that are not CELT keep saying what the encoder has found.
    const voices = frames.map(({ packet, voice }) => (frames.length > 1 && packet[0] < 0x80 ? encoderHeardVoice(packet) : voice));
    assert.deepEqual([back.stretch, back.silence], [sound.stretch, sound.silence]);
    assert.deepEqual(back.frames.map((f) => f.packet), frames.map((f) => f.packet));
    assert.deepEqual(back.frames.map((f) => f.voice), voices);
  }
});

Deno.test("聲音封包：只收一個音框、沒有填充的 Opus 封包", () => {
  const cases = { "78 11": true, "78": true, "": false, "79 11 22": false, "7b 41 01 11 00": false };
  for (const [packet, expected] of Object.entries(cases)) assert.equal(isSingleFrame(hex(packet)), expected, packet);
});

Deno.test("聲音封包：兩個一組時，和 linejs 寫的一樣，拆開後聽起來也一樣", async () => {
  const factory = await opusCodecFactory();
  const format = { sampleRate: 48_000, channels: 1 } as const;
  for (const signal of ["music", "voice"] as const) {
    const encoder = factory.newEncoder({ ...format, frameDurationMs: 20, bitrate: 32_000, signal, vbr: true });
    const before = factory.newDecoder(format);
    const after = factory.newDecoder(format);
    const frames: Frame[] = [];
    for (let f = 0; f < 40; f++) {
      const samples = Int16Array.from({ length: 960 }, (_, i) => 6000 * Math.sin((2 * Math.PI * 330 * (i + f * 960)) / 48_000));
      const packet = encoder.encode({ ...format, samples })!;
      assert.ok(isSingleFrame(packet));
      frames.push({ packet, voice: f % 3 !== 0 });
    }
    const listen = (codec: typeof before, packets: Uint8Array[]) => packets.map((packet) => codec.decode(packet)!.samples);
    const pairs = Array.from({ length: 20 }, (_, i) => frames.slice(i * 2, i * 2 + 2));
    const payloads = pairs.map((pair) => packSound({ stretch: 1, silence: false, frames: pair }));
    const unpacked = payloads.flatMap((payload) => unpackSound(payload)!.frames.map(({ packet }) => packet));
    assert.deepEqual(listen(after, unpacked), listen(before, frames.map(({ packet }) => packet)));
    for (const codec of [encoder, before, after]) codec.close?.();

    // linejs can only pair frames of the same kind, and numbers its first two payloads 0.
    let compared = 0;
    for (const [i, pair] of pairs.entries()) {
      if (pair[0].packet[0] !== pair[1].packet[0]) continue;
      const [theirs] = packetizeNativeGroupOpusPairs(pair.map(({ packet }) => packet), {
        inputPrefixBytes: 0,
        frameActivity: pair.map(({ voice }) => voice),
      });
      assert.equal(payloads[i].toHex().slice(2), theirs.toHex().slice(2));
      compared++;
    }
    assert.ok(compared > 10);
  }
});
