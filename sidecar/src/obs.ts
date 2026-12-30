// LINE's file storage ("obs"). linejs ignores the storage server's answer to an upload: when LINE
// refuses a file, the upload call still returns normally and the file would look sent. The fetch
// here turns a refusal into an error that carries LINE's reason.

import type { Client } from "@evex/linejs";
import { enums, type Message } from "@evex-dev/linejs-types";
import { AsyncLocalStorage } from "node:async_hooks";
import http from "node:http";
import https from "node:https";

const OBS_HOST = "obs.line-apps.com";
/** Base64 JSON such as {"reason":"…","errorCode":49}: why the chat service refused the file. */
const TALK_EXCEPTION = "x-line-obs-talk-exception";

function errorName(code: unknown): string {
  const names = enums.ErrorCode as unknown as Record<string, unknown>;
  return Object.keys(names).find((name) => names[name] === code) ?? `錯誤代碼 ${code}`;
}

/** Why an upload was refused, from the server's answer: "HTTP 500, NOT_SUPPORT_SEND_FILE: …". */
export function refusalReason(status: number, exception: string | null): string {
  if (!exception) return `HTTP ${status}`;
  try {
    const bytes = Uint8Array.from(atob(exception), (c) => c.charCodeAt(0));
    const { errorCode, reason } = JSON.parse(new TextDecoder().decode(bytes));
    return `HTTP ${status}, ${errorName(errorCode)}${reason ? `: ${reason}` : ""}`;
  } catch {
    return `HTTP ${status}`;
  }
}

/** Told about every bit of a file that has gone out. */
export const uploading = new AsyncLocalStorage<(bytes: number) => void>();

const UPLOAD_STEP = 64 * 1024;
/** Longest silence of the connection, not the length of the upload. */
const UPLOAD_IDLE_MS = 120_000;

/**
 * An upload that counts what has gone out. fetch cannot: it takes a file as a whole, or, given a
 * stream, leaves out the length that LINE's storage goes by.
 */
export async function countedUpload(request: Request, sent: (bytes: number) => void): Promise<Response> {
  const body = new Uint8Array(await request.arrayBuffer());
  const headers = { ...Object.fromEntries(request.headers), "content-length": String(body.length) };
  const { request: start } = request.url.startsWith("https:") ? https : http;
  return await new Promise<Response>((resolve, reject) => {
    const outgoing = start(request.url, { method: request.method, headers }, (incoming) => {
      const parts: Uint8Array[] = [];
      incoming.on("data", (part: Uint8Array) => parts.push(part));
      incoming.on("error", reject);
      incoming.on("end", () => {
        const answer = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          for (const one of Array.isArray(value) ? value : [value ?? ""]) answer.append(name, one);
        }
        const status = incoming.statusCode ?? 0;
        const empty = status === 204 || status === 304 || !parts.length;
        resolve(new Response(empty ? null : new Blob(parts as BlobPart[]), { status, headers: answer }));
      });
    });
    let over = false;
    outgoing.on("error", (error: Error) => {
      over = true;
      reject(error);
    });
    // An early answer is a refusal: the rest of the file need not go out.
    outgoing.on("response", () => (over = true));
    outgoing.setTimeout(UPLOAD_IDLE_MS, () => outgoing.destroy(new Error("上傳中斷：連線太久沒有反應")));
    const step = (at: number) => {
      if (over) return;
      if (at >= body.length) return void outgoing.end();
      const part = body.subarray(at, at + UPLOAD_STEP);
      outgoing.write(part, (error) => {
        if (error || over) return;
        sent(part.length);
        step(at + part.length);
      });
    };
    step(0);
  });
}

/** The fetch linejs uses for everything; only uploads behave differently. */
export async function lineFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  // linejs passes a finished Request; wrapping it again could disturb a streaming body.
  const request = input instanceof Request && !init ? input : new Request(input, init);
  const upload = request.method === "POST" && new URL(request.url).host === OBS_HOST;
  const sent = uploading.getStore();
  const response = upload && sent ? await countedUpload(request, sent) : await fetch(request);
  if (response.ok || !upload) return response;
  await response.body?.cancel();
  throw new Error(`上傳被 LINE 拒絕（${refusalReason(response.status, response.headers.get(TALK_EXCEPTION))}）`);
}

const DOWNLOAD_MS = 60_000;

/** What LINE wants to hear before it hands out an encrypted file: which message it belongs to. */
function talkMeta(messageId: string): string {
  // The Thrift form of a message with nothing but its id (field 4) and an empty list (field 27).
  const id = new TextEncoder().encode(messageId);
  const message = Uint8Array.from([11, 0, 4, 0, 0, 0, id.length, ...id, 15, 0, 27, 12, 0, 0, 0, 0, 0]);
  return btoa(JSON.stringify({ message: btoa(String.fromCharCode(...message)) }));
}

/** An encrypted message's file, still encrypted; `suffix` picks what LINE keeps next to it. */
export async function fetchSealed(client: Client, raw: Message, suffix: string, range?: string): Promise<Response> {
  const { SID, OID } = raw.contentMetadata as Record<string, string>;
  return await client.base.fetch(`https://${OBS_HOST}/r/talk/${SID}/${OID}${suffix}`, {
    headers: {
      ...client.base.request.getHeader("GET"),
      "X-Talk-Meta": talkMeta(String(raw.id)),
      ...(range ? { range } : {}),
    },
    signal: AbortSignal.timeout(DOWNLOAD_MS),
  });
}

/** Files of communities ("m…") are kept apart from those of other chats. */
export const inSquare = (raw: Message): boolean => String(raw.to ?? "").startsWith("m");

/** A message's unencrypted file. */
export async function fetchPlain(client: Client, raw: Message, range?: string): Promise<Response> {
  const headers: Record<string, string> = range ? { range } : {};
  // Media from official accounts and bots is served from a plain URL, which needs no login.
  const url = (raw.contentMetadata as Record<string, string> | undefined)?.DOWNLOAD_URL;
  return await client.base.fetch(url || `https://${OBS_HOST}/r/${inSquare(raw) ? "g2" : "talk"}/m/${raw.id}`, {
    headers: url ? headers : { ...client.base.request.getHeader("GET"), ...headers },
    signal: AbortSignal.timeout(DOWNLOAD_MS),
  });
}
