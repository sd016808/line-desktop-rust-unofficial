// Playing a message's video while it downloads. The app's player asks for stretches of the file;
// they are fetched from LINE in blocks, decrypted, and kept in a file on disk. Once every block is
// there, that file becomes the cached video, as if it had been downloaded whole.

import type { Client } from "@evex/linejs";
import type { Message } from "@evex-dev/linejs-types";
import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import { join } from "node:path";
import { errorMessage, log } from "./io.ts";
import { adoptFile, cachedFull, getMedia, isSealed, mediaDir, rawMessage } from "./media.ts";
import { fetchPlain, fetchSealed } from "./obs.ts";
import { requireClient } from "./session.ts";
import { requireDigits } from "./util.ts";

/** LINE keeps a checksum for each 128 KiB of an encrypted video. */
const PIECE = 128 * 1024;
export const BLOCK = 4 * PIECE;
/** Blocks fetched before the player asks for them. */
const AHEAD = 2;
const TAG = 32;

/** A video on LINE's servers, readable from any block. */
export interface Remote {
  size: number;
  block(index: number): Promise<Uint8Array>;
}

/** This video cannot be read in parts; it has to be downloaded whole. */
class WholeOnly extends Error {}

type Fetch = (suffix: string, range?: string) => Promise<Response>;

/** Gets a stretch of the file, trying a second time when the connection fails. */
async function part(get: Fetch, range: string): Promise<{ bytes: Uint8Array; total: number }> {
  for (let attempt = 1;; attempt++) {
    try {
      const response = await get("", range);
      if (response.status !== 206) {
        await response.body?.cancel();
        if (response.ok) throw new WholeOnly("LINE 沒有分段提供這個檔案");
        throw new Error(`下載失敗（HTTP ${response.status}）`);
      }
      const total = Number(/\/(\d+)$/.exec(response.headers.get("content-range") ?? "")?.[1]);
      return { bytes: new Uint8Array(await response.arrayBuffer()), total };
    } catch (error) {
      if (attempt > 1 || error instanceof WholeOnly || /HTTP 4/.test(errorMessage(error))) throw error;
    }
  }
}

const rangeOf = (index: number, size: number): [number, number] => [
  index * BLOCK,
  Math.min(size, (index + 1) * BLOCK),
];

async function readBlock(get: Fetch, index: number, size: number): Promise<Uint8Array> {
  const [start, end] = rangeOf(index, size);
  const { bytes } = await part(get, `bytes=${start}-${end - 1}`);
  if (bytes.length !== end - start) throw new Error("下載到的影片片段不完整");
  return bytes;
}

export async function openPlain(get: Fetch): Promise<Remote> {
  const { total } = await part(get, "bytes=0-0");
  if (!(total > 0)) throw new WholeOnly("不知道影片的大小");
  return { size: total, block: (index) => readBlock(get, index, total) };
}

/**
 * An encrypted video: the file is followed by a tag, which signs the list of checksums kept next to
 * it. With the list proven right, each piece can be checked and decrypted on its own.
 */
export async function openSealed(
  get: Fetch,
  keys: { encKey: Uint8Array; macKey: Uint8Array; nonce: Uint8Array },
): Promise<Remote> {
  const [tail, list] = await Promise.all([part(get, `bytes=-${TAG}`), get("__ud-hash")]);
  if (!list.ok) {
    await list.body?.cancel();
    throw new WholeOnly("這部影片沒有分段的檢查碼");
  }
  const sums = new Uint8Array(await list.arrayBuffer());
  const size = tail.total - TAG;
  const signed = crypto.createHmac("sha256", keys.macKey).update(sums).digest();
  if (
    !(size > 0) || sums.length !== Math.ceil(size / PIECE) * 32 || tail.bytes.length !== TAG ||
    !crypto.timingSafeEqual(signed, tail.bytes)
  ) throw new WholeOnly("這部影片的檢查碼不是分段的");
  return {
    size,
    async block(index) {
      const bytes = await readBlock(get, index, size);
      const first = index * (BLOCK / PIECE);
      for (let at = 0; at < bytes.length; at += PIECE) {
        const sum = crypto.createHash("sha256").update(bytes.subarray(at, at + PIECE)).digest();
        const n = first + at / PIECE;
        if (!sum.equals(sums.subarray(n * 32, (n + 1) * 32))) throw new Error("影片內容和檢查碼不符");
      }
      // AES-CTR can start anywhere: the counter is the number of 16-byte steps from the beginning.
      const iv = Buffer.from(keys.nonce);
      iv.writeUInt32BE((index * BLOCK) / 16, 12);
      return new Uint8Array(crypto.createDecipheriv("aes-256-ctr", keys.encKey, iv).update(bytes));
    },
  };
}

/** A video being fetched, block by block, into a file. */
export class Download {
  readonly size: number;
  #remote: Remote;
  #path: string;
  #done: (path: string) => Promise<void>;
  #have = new Set<number>();
  #coming = new Map<number, Promise<Uint8Array>>();
  /** Reads and writes of the file, one after the other. */
  #disk: Promise<unknown> = Promise.resolve();
  #closed = false;

  constructor(remote: Remote, path: string, done: (path: string) => Promise<void>) {
    this.size = remote.size;
    this.#remote = remote;
    this.#path = path;
    this.#done = done;
  }

  get #count(): number {
    return Math.ceil(this.size / BLOCK);
  }

  #queue<T>(job: () => Promise<T>): Promise<T> {
    const result = this.#disk.then(job);
    this.#disk = result.catch(() => {});
    return result;
  }

  #load(index: number): Promise<Uint8Array> {
    let job = this.#coming.get(index);
    if (!job) {
      job = (async () => {
        const bytes = await this.#remote.block(index);
        await this.#queue(async () => {
          if (this.#closed) return;
          using file = await Deno.open(this.#path, { write: true, create: true });
          await file.seek(index * BLOCK, Deno.SeekMode.Start);
          for (let at = 0; at < bytes.length;) at += await file.write(bytes.subarray(at));
          this.#have.add(index);
        });
        if (this.#have.size === this.#count) await this.#finish();
        return bytes;
      })().finally(() => this.#coming.delete(index));
      this.#coming.set(index, job);
    }
    return job;
  }

  #finish(): Promise<void> {
    return this.#queue(async () => {
      if (this.#closed) return;
      this.#closed = true;
      await this.#done(this.#path);
    });
  }

  /** From `start` to the end of its block at most, or null once the file has moved to the cache. */
  async read(start: number, end: number): Promise<Uint8Array | null> {
    const index = Math.floor(start / BLOCK);
    const [from, to] = rangeOf(index, this.size);
    const stop = Math.min(end, to);
    for (let next = index + 1; next <= index + AHEAD && next < this.#count; next++) {
      if (!this.#have.has(next)) this.#load(next).catch(() => {}); // asked for again when needed
    }
    if (!this.#have.has(index)) return (await this.#load(index)).subarray(start - from, stop - from);
    return await this.#queue(async () => this.#closed ? null : await readFile(this.#path, start, stop));
  }

  /** Stops writing, so the file can be deleted. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#disk;
  }
}

async function readFile(path: string, start: number, end: number): Promise<Uint8Array> {
  using file = await Deno.open(path);
  await file.seek(start, Deno.SeekMode.Start);
  const bytes = new Uint8Array(end - start);
  let at = 0;
  while (at < bytes.length) {
    const n = await file.read(bytes.subarray(at));
    if (n === null) break;
    at += n;
  }
  return bytes.subarray(0, at);
}

// ---------- the app's requests ----------

const downloads = new Map<string, Promise<Download>>();

async function open(id: string): Promise<Download> {
  const raw = rawMessage(id);
  if (!raw) throw new Error("找不到這則訊息的資料，請重新打開這個聊天");
  const remote = await openRemote(requireClient(), raw);
  return new Download(remote, join(mediaDir, `${id}.partial`), async (path) => {
    try {
      await adoptFile(id, path);
    } finally {
      downloads.delete(id); // if that failed, the next request starts over
    }
  });
}

export async function openRemote(client: Client, raw: Message): Promise<Remote> {
  if (!isSealed(raw)) return await openPlain((_, range) => fetchPlain(client, raw, range));
  const { keyMaterial } = await client.base.e2ee.decryptE2EEDataMessage(raw);
  const keys = await client.base.e2ee.deriveKeyMaterial(Buffer.from(keyMaterial, "base64"));
  return await openSealed((suffix, range) => fetchSealed(client, raw, suffix, range), keys);
}

/** Part of a message's video, from `start` on: as much as is at hand, but no more than up to `end`. */
export async function readStream(
  params: Record<string, unknown>,
): Promise<{ data: string; size: number }> {
  const id = requireDigits(params, "messageId");
  const start = Number(params.start ?? 0);
  const last = params.end == null ? Infinity : Number(params.end);
  if (!Number.isSafeInteger(start) || start < 0 || !(last >= start)) throw new Error("參數 start 不正確");
  const answer = (bytes: Uint8Array, size: number) => ({ data: Buffer.from(bytes).toString("base64"), size });

  let file = await cachedFull(id);
  if (!file) {
    let job = downloads.get(id);
    if (!job) {
      job = open(id);
      downloads.set(id, job);
      job.catch(() => downloads.delete(id));
    }
    try {
      const download = await job;
      // Nothing there: the app answers that the range is wrong.
      if (start >= download.size) return answer(new Uint8Array(), download.size);
      const bytes = await download.read(start, Math.min(last, download.size));
      if (bytes) return answer(bytes, download.size);
    } catch (error) {
      if (!(error instanceof WholeOnly)) throw error;
      log(`影片不能邊下載邊播放，改成整個下載：${error.message}`);
      await getMedia({ messageId: id, preview: false });
    }
    file = await cachedFull(id);
    if (!file) throw new Error("找不到下載好的影片");
  }
  const end = Math.min(last, file.size, start + BLOCK);
  return answer(end > start ? await readFile(file.path, start, end) : new Uint8Array(), file.size);
}

/** Forgets unfinished videos: called on logout, before the folder is emptied. */
export async function closeStreams(): Promise<void> {
  const open = [...downloads.values()];
  downloads.clear();
  for (const job of open) await job.then((download) => download.close(), () => {});
}
