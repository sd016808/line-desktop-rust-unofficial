// LINE's file storage ("obs"). linejs ignores the storage server's answer to an upload: when LINE
// refuses a file, the upload call still returns normally and the file would look sent. The fetch
// here turns a refusal into an error that carries LINE's reason.

import { enums } from "@evex-dev/linejs-types";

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
