// Message media: remembers raw media messages (downloads need their metadata and E2EE
// chunks), downloads images, videos, audio and files into a cache folder the app can show,
// and reads files to send.

import type { Message } from "@evex-dev/linejs-types";
import { Buffer } from "node:buffer";
import { mkdirSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { errorMessage, log } from "./io.ts";
import { fetchSealed, inSquare } from "./obs.ts";
import { cacheDir } from "./paths.ts";
import { requireClient } from "./session.ts";
import { contentTypeName, formatSize, requireDigits } from "./util.ts";

export type MediaKind = "image" | "video" | "audio" | "file";
/** linejs's upload types; "gif" is sent as an image. */
export type UploadType = "image" | "gif" | "video" | "audio" | "file";

export const MEDIA_KINDS: Readonly<Record<string, MediaKind>> = {
  IMAGE: "image",
  VIDEO: "video",
  AUDIO: "audio",
  FILE: "file",
};

export interface MediaFile {
  path: string;
  name: string;
  size: number;
  mime: string;
}

export interface Upload {
  bytes: Uint8Array;
  name: string;
  mime: string;
  type: UploadType;
}

const MAX_UPLOAD = 200 * 1024 * 1024;

// The app shows cached files through Tauri's asset protocol, scoped to this folder.
export const mediaDir = join(cacheDir, "media");
mkdirSync(mediaDir, { recursive: true });

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".zip": "application/zip",
};

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "audio/mpeg": ".mp3",
};

const DEFAULT_EXT: Readonly<Record<MediaKind, string>> = {
  image: ".jpg",
  video: ".mp4",
  audio: ".m4a",
  file: ".bin",
};

function mimeOf(name: string): string {
  return MIME_BY_EXT[extname(name).toLowerCase()] ?? "application/octet-stream";
}

/** Recognises the formats LINE uses from their first bytes, since names are often missing. */
function sniffExt(b: Uint8Array): string | undefined {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return ".jpg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return ".png";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return ".gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57) return ".webp";
  // ISO base media ("ftyp"): MP4 video and M4A audio.
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
    return brand.startsWith("M4A") ? ".m4a" : brand.startsWith("qt") ? ".mov" : ".mp4";
  }
  return undefined;
}

function extFor(mime: string, name: string, kind: MediaKind): string {
  const fromName = extname(name).toLowerCase();
  if (/^\.[a-z0-9]{1,10}$/.test(fromName)) return fromName;
  return EXT_BY_MIME[mime.split(";")[0].trim().toLowerCase()] ?? DEFAULT_EXT[kind];
}

// ---------- raw messages ----------

const RAW_LIMIT = 5000;
const raws = new Map<string, Message>();
/** File names learnt this session (E2EE files carry theirs inside the encrypted part). */
const knownNames = new Map<string, string>();

export function rememberRaw(message: Message): void {
  const id = String(message?.id ?? "");
  if (!/^\d+$/.test(id)) return;
  raws.delete(id);
  raws.set(id, message);
  const name = message.contentMetadata?.FILE_NAME;
  if (typeof name === "string" && name) knownNames.set(id, name);
  if (raws.size > RAW_LIMIT) {
    const oldest = raws.keys().next().value;
    if (oldest !== undefined) raws.delete(oldest);
  }
}

export const rawMessage = (id: string): Message | undefined => raws.get(id);

/** Whether a message's file is end-to-end encrypted. */
export const isSealed = (raw?: Message): boolean => Array.isArray(raw?.chunks) && raw.chunks.length > 0;

// ---------- cache ----------

/** `${messageId}.${variant}` → path of a file already downloaded. */
const index = new Map<string, string>();
let indexed = false;
const inflight = new Map<string, Promise<MediaFile>>();

function loadIndex(): void {
  if (indexed) return;
  indexed = true;
  try {
    for (const entry of Deno.readDirSync(mediaDir)) {
      const match = entry.isFile ? /^(\d+|album-\w+)\.(full|preview)\.[a-z0-9]+$/i.exec(entry.name) : null;
      if (match) index.set(`${match[1]}.${match[2]}`, join(mediaDir, entry.name));
      // A video whose download was not finished when the app closed.
      else if (/^\d+\.partial$/.test(entry.name)) Deno.removeSync(join(mediaDir, entry.name));
    }
  } catch (error) {
    log("無法讀取媒體快取：", errorMessage(error));
  }
}

async function cachedFile(key: string): Promise<{ path: string; size: number } | null> {
  const path = index.get(key);
  if (!path) return null;
  try {
    const info = await Deno.stat(path);
    if (info.isFile && info.size > 0) return { path, size: info.size };
  } catch {
    // Deleted from the cache folder: download it again.
  }
  index.delete(key);
  return null;
}

async function store(
  id: string,
  variant: "full" | "preview",
  bytes: Uint8Array,
  ext: string,
): Promise<string> {
  const path = join(mediaDir, `${id}.${variant}${ext}`);
  await Deno.writeFile(path, bytes);
  index.set(`${id}.${variant}`, path);
  return path;
}

/** The whole file of a message, if it has been downloaded. */
export function cachedFull(id: string): Promise<{ path: string; size: number } | null> {
  loadIndex();
  return cachedFile(`${id}.full`);
}

/** Makes a finished download the cached file of its message. */
export async function adoptFile(id: string, from: string): Promise<void> {
  const path = join(mediaDir, `${id}.full.mp4`);
  await Deno.rename(from, path);
  index.set(`${id}.full`, path);
}

function nameFor(id: string, path: string): string {
  return knownNames.get(id) ?? `line-${id}${extname(path)}`;
}

/** Deletes everything downloaded: called on logout. */
export async function clearMedia(): Promise<void> {
  raws.clear();
  knownNames.clear();
  index.clear();
  inflight.clear();
  indexed = true;
  try {
    await Deno.remove(mediaDir, { recursive: true });
  } catch {
    // Nothing was cached.
  }
  mkdirSync(mediaDir, { recursive: true });
}

// ---------- downloading ----------

/** Downloads a message's image, video, audio or file (or its preview) into the cache. */
export function getMedia(params: Record<string, unknown>): Promise<MediaFile> {
  const id = requireDigits(params, "messageId");
  const preview = params.preview === true;
  const key = `${id}:${preview}`;
  let job = inflight.get(key);
  if (!job) {
    job = download(id, preview).finally(() => inflight.delete(key));
    inflight.set(key, job);
  }
  return job;
}

async function download(id: string, wantPreview: boolean): Promise<MediaFile> {
  loadIndex();
  const raw = raws.get(id);
  const e2ee = isSealed(raw);
  const video = raw !== undefined && MEDIA_KINDS[contentTypeName(raw.contentType)] === "video";
  if (wantPreview && video) return await videoPreview(id, raw);
  // For an encrypted picture the full file is the preview.
  const variant = wantPreview && !e2ee ? "preview" : "full";
  const hit = (await cachedFile(`${id}.${variant}`)) ??
    (variant === "preview" ? await cachedFile(`${id}.full`) : null);
  if (hit) return { path: hit.path, size: hit.size, name: nameFor(id, hit.path), mime: mimeOf(hit.path) };
  if (!raw) throw new Error("找不到這則訊息的資料，請重新打開這個聊天");

  const client = requireClient();
  const meta = (raw.contentMetadata ?? {}) as Record<string, string>;
  let blob: Blob;
  if (meta.DOWNLOAD_URL) {
    // Media from official accounts and bots is served from a plain URL.
    const url = variant === "preview" && meta.PREVIEW_URL ? meta.PREVIEW_URL : meta.DOWNLOAD_URL;
    const response = await client.base.fetch(url);
    if (!response.ok) throw new Error(`下載失敗（HTTP ${response.status}）`);
    blob = await response.blob();
  } else if (e2ee) {
    const file = await client.base.obs.downloadMediaByE2EE(raw);
    if (!file) throw new Error("下載失敗：這則訊息沒有檔案資料");
    if (file.name && !knownNames.has(id)) knownNames.set(id, file.name);
    blob = file;
  } else {
    const file = await client.base.obs.downloadMessageData({
      messageId: id,
      isPreview: variant === "preview",
      isSquare: inSquare(raw),
    });
    if (file.name && !knownNames.has(id)) knownNames.set(id, file.name);
    blob = file;
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (!bytes.length) throw new Error("下載到的檔案是空的");
  const kind = MEDIA_KINDS[contentTypeName(raw.contentType)] ?? "file";
  const ext = (kind === "file" ? undefined : sniffExt(bytes)) ??
    extFor(blob.type, knownNames.get(id) ?? "", kind);
  const path = await store(id, variant, bytes, ext);
  return { path, size: bytes.length, name: nameFor(id, path), mime: mimeOf(path) };
}

/** The still picture LINE keeps with a video. The video itself is never downloaded for this. */
async function videoPreview(id: string, raw: Message): Promise<MediaFile> {
  const cached = await cachedFile(`${id}.preview`);
  if (cached) return { ...cached, name: nameFor(id, cached.path), mime: mimeOf(cached.path) };
  const client = requireClient();
  const meta = (raw.contentMetadata ?? {}) as Record<string, string>;
  let bytes: Uint8Array;
  if (isSealed(raw)) {
    const response = await fetchSealed(client, raw, "__ud-preview");
    if (!response.ok) throw new Error(`沒有預覽圖（HTTP ${response.status}）`);
    const { keyMaterial } = await client.base.e2ee.decryptE2EEDataMessage(raw);
    const sealed = Buffer.from(await response.arrayBuffer());
    bytes = new Uint8Array(await client.base.e2ee.decryptByKeyMaterial(sealed, keyMaterial));
  } else if (meta.DOWNLOAD_URL) {
    if (!meta.PREVIEW_URL) throw new Error("沒有預覽圖");
    const response = await client.base.fetch(meta.PREVIEW_URL);
    if (!response.ok) throw new Error(`沒有預覽圖（HTTP ${response.status}）`);
    bytes = new Uint8Array(await response.arrayBuffer());
  } else {
    const file = await client.base.obs.downloadMessageData({ messageId: id, isPreview: true, isSquare: inSquare(raw) });
    bytes = new Uint8Array(await file.arrayBuffer());
  }
  const ext = sniffExt(bytes);
  if (!ext || !IMAGE_EXTS.has(ext) && ext !== ".webp") throw new Error("沒有預覽圖");
  const path = await store(id, "preview", bytes, ext);
  return { path, size: bytes.length, name: nameFor(id, path), mime: mimeOf(path) };
}

/** A picture or video of an album: from the cache, or downloaded into it. */
export function getAlbumFile(objectId: string, kind: "image" | "video", load: () => Promise<Uint8Array>): Promise<MediaFile> {
  const id = `album-${objectId.replace(/\W/g, "_")}`;
  let job = inflight.get(id);
  if (!job) {
    job = (async (): Promise<MediaFile> => {
      loadIndex();
      let file = await cachedFile(`${id}.full`);
      if (!file) {
        const bytes = await load();
        if (!bytes.length) throw new Error("下載到的檔案是空的");
        file = { path: await store(id, "full", bytes, sniffExt(bytes) ?? DEFAULT_EXT[kind]), size: bytes.length };
      }
      return { ...file, name: basename(file.path), mime: mimeOf(file.path) };
    })().finally(() => inflight.delete(id));
    inflight.set(id, job);
  }
  return job;
}

/** Copies a message's file to a place the user picked. */
export async function saveMedia(params: Record<string, unknown>): Promise<{ path: string }> {
  const dest = typeof params.path === "string" ? params.path.trim() : "";
  if (!dest) throw new Error("缺少儲存位置");
  const file = await getMedia({ messageId: params.messageId, preview: false });
  await Deno.copyFile(file.path, dest);
  return { path: dest };
}

// ---------- sending ----------

const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".m4v"]);

/** Reads a file to send, from a path on disk or from base64 data (a pasted image). */
export async function readUpload(params: Record<string, unknown>): Promise<Upload> {
  let bytes: Uint8Array;
  let name: string;
  if (typeof params.path === "string" && params.path) {
    const info = await Deno.stat(params.path);
    if (!info.isFile) throw new Error("只能傳送檔案，不能傳送資料夾");
    if (info.size > MAX_UPLOAD) throw new Error(`檔案太大（${formatSize(info.size)}），上限是 200 MB`);
    bytes = await Deno.readFile(params.path);
    name = basename(params.path);
  } else if (typeof params.data === "string" && params.data) {
    bytes = new Uint8Array(Buffer.from(params.data, "base64"));
    const given = typeof params.name === "string" ? basename(params.name) : "";
    name = given || `image-${Date.now()}.png`;
  } else {
    throw new Error("缺少要傳送的檔案");
  }
  if (!bytes.length) throw new Error("檔案是空的");
  if (bytes.length > MAX_UPLOAD) throw new Error(`檔案太大（${formatSize(bytes.length)}），上限是 200 MB`);
  return { bytes, name, mime: mimeOf(name), type: uploadTypeOf(name, bytes) };
}

/**
 * What to send a file as. LINE refuses pictures whose content is not what their name says (a WebP
 * saved as .jpg, common for pictures from the web), so those go as ordinary files.
 */
export function uploadTypeOf(name: string, bytes: Uint8Array): UploadType {
  const ext = extname(name).toLowerCase();
  const actual = sniffExt(bytes);
  if (IMAGE_EXTS.has(ext)) {
    return actual === ".gif" ? "gif" : actual === ".jpg" || actual === ".png" ? "image" : "file";
  }
  if (VIDEO_EXTS.has(ext)) return actual === ".mp4" || actual === ".mov" ? "video" : "file";
  return "file";
}

/** A video's length, from its header: LINE shows whatever length the sender gives. */
export function videoDurationMs(upload: Pick<Upload, "bytes" | "type">): number | undefined {
  if (upload.type !== "video") return undefined;
  const { bytes } = upload;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  /** The content range of the first `type` box between two offsets (ISO base media format). */
  const box = (type: string, start: number, end: number): [number, number] | undefined => {
    for (let at = start; at + 16 <= end;) {
      const short = view.getUint32(at);
      const size = short === 1 ? Number(view.getBigUint64(at + 8)) : short === 0 ? end - at : short;
      const header = short === 1 ? 16 : 8;
      if (size < header) return undefined;
      if (String.fromCharCode(...bytes.subarray(at + 4, at + 8)) === type) {
        return [at + header, Math.min(end, at + size)];
      }
      at += size;
    }
    return undefined;
  };
  const moov = box("moov", 0, bytes.length);
  const mvhd = moov && box("mvhd", ...moov);
  if (!mvhd) return undefined;
  const [at, end] = mvhd;
  // Version 1 has 64-bit times. The fields: version, created, modified, time scale, duration.
  const long = bytes[at] === 1;
  if (at + (long ? 32 : 20) > end) return undefined;
  const scale = view.getUint32(at + (long ? 20 : 12));
  const length = long ? Number(view.getBigUint64(at + 24)) : view.getUint32(at + 16);
  const ms = Math.round((length / scale) * 1000);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

/** Puts a file we just sent into the cache, so showing it needs no download. */
export async function cacheSent(messageId: string, upload: Upload): Promise<void> {
  if (!/^\d+$/.test(messageId)) return;
  loadIndex();
  // LINE's own report of the message can come first, and the file be shown already.
  if (await cachedFile(`${messageId}.full`)) return;
  knownNames.set(messageId, upload.name);
  const kind: MediaKind = upload.type === "gif" ? "image" : upload.type;
  const ext = (kind === "file" ? undefined : sniffExt(upload.bytes)) ??
    extFor(upload.mime, upload.name, kind);
  try {
    await store(messageId, "full", upload.bytes, ext);
  } catch (error) {
    log("無法快取剛傳送的檔案：", errorMessage(error));
  }
}
