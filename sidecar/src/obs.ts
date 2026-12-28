// LINE's file storage ("obs"). linejs ignores the storage server's answer to an upload: when LINE
// refuses a file, the upload call still returns normally and the file would look sent. The fetch
// here turns a refusal into an error that carries LINE's reason.

import type { Client } from "@evex/linejs";
import { enums, type Message } from "@evex-dev/linejs-types";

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

/** The fetch linejs uses for everything; only refused uploads behave differently. */
export async function lineFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  // linejs passes a finished Request; wrapping it again could disturb a streaming body.
  const request = input instanceof Request && !init ? input : new Request(input, init);
  const response = await fetch(request);
  if (response.ok || request.method !== "POST" || new URL(request.url).host !== OBS_HOST) return response;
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

/** A message's unencrypted file. */
export async function fetchPlain(client: Client, raw: Message, range?: string): Promise<Response> {
  const headers: Record<string, string> = range ? { range } : {};
  // Media from official accounts and bots is served from a plain URL, which needs no login.
  const url = (raw.contentMetadata as Record<string, string> | undefined)?.DOWNLOAD_URL;
  return await client.base.fetch(url || `https://${OBS_HOST}/r/talk/m/${raw.id}`, {
    headers: url ? headers : { ...client.base.request.getHeader("GET"), ...headers },
    signal: AbortSignal.timeout(DOWNLOAD_MS),
  });
}
