// Playing a video while it downloads, against a stand-in for LINE's storage: nothing here reaches LINE.
import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { join } from "node:path";
import { BLOCK, Download, openPlain, openSealed, type Remote } from "../src/stream.ts";

const PIECE = 128 * 1024;
const keys = {
  encKey: crypto.randomBytes(32),
  macKey: crypto.randomBytes(32),
  nonce: Buffer.concat([crypto.randomBytes(12), Buffer.alloc(4)]),
};

/** A video as the LINE app uploads it: the encrypted file with its tag, and the checksums. */
function seal(video: Uint8Array): { file: Buffer; sums: Buffer } {
  const sealed = crypto.createCipheriv("aes-256-ctr", keys.encKey, keys.nonce).update(video);
  const sums: Buffer[] = [];
  for (let at = 0; at < sealed.length; at += PIECE) {
    sums.push(crypto.createHash("sha256").update(sealed.subarray(at, at + PIECE)).digest());
  }
  const list = Buffer.concat(sums);
  const tag = crypto.createHmac("sha256", keys.macKey).update(list).digest();
  return { file: Buffer.concat([sealed, tag]), sums: list };
}

function storage(file: Uint8Array, sums?: Uint8Array) {
  const asked: string[] = [];
  // deno-lint-ignore require-await
  const get = async (suffix: string, range?: string): Promise<Response> => {
    asked.push(suffix || range!);
    if (suffix) return sums ? new Response(new Uint8Array(sums)) : new Response(null, { status: 404 });
    const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(range!)!;
    const start = from ? Number(from) : file.length - Number(to);
    const end = from ? Math.min(file.length, Number(to) + 1) : file.length;
    return new Response(new Uint8Array(file.subarray(start, end)), {
      status: 206,
      headers: { "content-range": `bytes ${start}-${end - 1}/${file.length}` },
    });
  };
  return { asked, get };
}

/** Plays a video from `start` the way the app does, one answer after the other. */
async function play(download: Download, start = 0, end = download.size): Promise<Buffer | null> {
  const parts: Uint8Array[] = [];
  for (let at = start; at < end;) {
    const bytes = await download.read(at, end);
    if (!bytes) return null;
    assert.ok(bytes.length > 0);
    parts.push(bytes);
    at += bytes.length;
  }
  return Buffer.concat(parts);
}

async function inFolder(job: (path: string) => Promise<void>): Promise<void> {
  Deno.mkdirSync(".data/test", { recursive: true });
  const folder = await Deno.makeTempDir({ dir: ".data/test" });
  try {
    await job(join(folder, "1.partial"));
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
}

for (const size of [1, 15, PIECE, BLOCK, BLOCK + 1, 3 * BLOCK + PIECE + 7]) {
  Deno.test(`an encrypted video of ${size} bytes comes out whole`, () =>
    inFolder(async (path) => {
      const video = crypto.randomBytes(size);
      const { file, sums } = seal(video);
      let finished = 0;
      const remote = await openSealed(storage(file, sums).get, keys);
      // deno-lint-ignore require-await
      const download = new Download(remote, path, async () => void finished++);
      const seen: Buffer[] = [];
      for (let at = 0; at < size;) {
        const bytes = await download.read(at, size);
        if (!bytes) break; // finished: the app reads the cached file from here on
        seen.push(Buffer.from(bytes));
        at += bytes.length;
      }
      const got = Buffer.concat(seen);
      assert.ok(got.equals(video.subarray(0, got.length)));
      while (!finished) await new Promise((resolve) => setTimeout(resolve, 5));
      await download.close();
      assert.equal(finished, 1);
      assert.ok(Buffer.from(await Deno.readFile(path)).equals(video));
    }));
}

Deno.test("jumping ahead fetches only what is near", () =>
  inFolder(async (path) => {
    const video = crypto.randomBytes(12 * BLOCK);
    const { asked, get } = storage(video);
    const download = new Download(await openPlain(get), path, async () => {});
    const at = 8 * BLOCK + 12345;
    assert.ok((await play(download, at, at + 1000))!.equals(video.subarray(at, at + 1000)));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok((await play(download, at, at + 1000))!.equals(video.subarray(at, at + 1000)));
    assert.equal(asked.length, 4); // the size, the block and two ahead; nothing twice
    await download.close();
  }));

Deno.test("a changed piece is refused", async () => {
  const { file, sums } = seal(crypto.randomBytes(2 * BLOCK));
  file[BLOCK + PIECE + 5] ^= 1;
  const remote = await openSealed(storage(file, sums).get, keys);
  await remote.block(0);
  await assert.rejects(remote.block(1), /檢查碼不符/);
});

Deno.test("checksums that are missing or not signed mean downloading it whole", async () => {
  const { file, sums } = seal(crypto.randomBytes(BLOCK));
  await assert.rejects(openSealed(storage(file).get, keys), /沒有分段的檢查碼/);
  const wrong = Buffer.from(sums);
  wrong[0] ^= 1;
  await assert.rejects(openSealed(storage(file, wrong).get, keys), /不是分段的/);
});

Deno.test("a lost connection is tried again, an expired file is not", async () => {
  const { get } = storage(crypto.randomBytes(100));
  let calls = 0;
  const remote: Remote = await openPlain((suffix, range) => {
    if (++calls === 1) return Promise.reject(new Error("connection reset"));
    return get(suffix, range);
  });
  assert.equal(remote.size, 100);
  calls = 0;
  // deno-lint-ignore require-await
  await assert.rejects(openPlain(async () => (calls++, new Response(null, { status: 410 }))), /HTTP 410/);
  assert.equal(calls, 1);
});
