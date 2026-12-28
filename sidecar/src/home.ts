// LINE's web services for profile covers, notes and albums. They speak JSON over HTTPS through the
// same gateway as everything else, and each one ("channel") wants a token of its own.

import type { Client } from "@evex/linejs";
import { myMid } from "./session.ts";
import { field } from "./util.ts";

export type Service = "home" | "note" | "album";

const SERVICES: Readonly<Record<Service, { channel: string; prefix: string }>> = {
  home: { channel: "1341209850", prefix: "/hm" },
  note: { channel: "1341209850", prefix: "/ext/note/nt" },
  album: { channel: "1375220249", prefix: "/ext/album" },
};
const TIMEOUT_MS = 20_000;
/** A token is replaced this long before LINE says it ends. */
const SPARE_MS = 10 * 60_000;

export interface HomeRequest {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
}

/** What LINE answered instead of a result. */
export class HomeError extends Error {
  constructor(message: string, readonly status: number, readonly code?: number) {
    super(message);
  }
}

interface Token {
  value: string;
  /** When it ends; Infinity when LINE does not say. */
  until: number;
}

/** Tokens belong to a login, so they go when its client does. */
const tokens = new WeakMap<Client, Map<string, Promise<Token>>>();

async function issueToken(client: Client, channelId: string): Promise<Token> {
  const issued = await client.base.channel.approveChannelAndIssueChannelToken({ channelId });
  const value = field(issued, "channelAccessToken", 5);
  if (typeof value !== "string" || !value) throw new Error("LINE 沒有給這項服務的憑證");
  const until = Number(field(issued, "expiration", 3));
  return { value, until: until > Date.now() ? until : Infinity };
}

/** The token for a service. With `fresh`, one that LINE has just refused is replaced. */
export async function channelToken(client: Client, service: Service, fresh = false): Promise<string> {
  let known = tokens.get(client);
  if (!known) tokens.set(client, known = new Map());
  const { channel } = SERVICES[service];
  let job = fresh ? undefined : known.get(channel);
  if (job && (await job.catch(() => null))?.until! - SPARE_MS < Date.now()) job = undefined;
  if (!job) {
    job = issueToken(client, channel);
    known.set(channel, job);
    // A failure is not worth remembering.
    job.catch(() => known.delete(channel));
  }
  return (await job).value;
}

/** The headers that these services want, besides the ones for a certain request. */
export async function homeHeaders(client: Client, service: Service, fresh = false): Promise<Record<string, string>> {
  const { base } = client;
  return {
    "user-agent": base.request.userAgent,
    "x-line-application": base.request.systemType,
    "x-line-mid": myMid(client),
    "x-line-access": base.authToken ?? "",
    "x-line-channeltoken": await channelToken(client, service, fresh),
    "x-line-bdbtemplateversion": "v1",
    "x-lal": "zh_TW",
    "x-lsr": "TW",
    "x-lpv": "1",
  };
}

function address(client: Client, service: Service, path: string, query: HomeRequest["query"] = {}): string {
  const url = new URL(`https://${client.base.request.endpoint}${SERVICES[service].prefix}${path}`);
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(name, String(value));
  }
  return url.href;
}

async function attempt<T>(client: Client, service: Service, path: string, request: HomeRequest, fresh: boolean): Promise<T> {
  const { method = "GET", query, body, headers } = request;
  const response = await client.base.fetch(address(client, service, path, query), {
    // The gateway takes everything as a POST; the header says what is meant.
    method: "POST",
    headers: {
      ...await homeHeaders(client, service, fresh),
      accept: "application/json",
      "content-type": "application/json; charset=UTF-8",
      "x-lhm": method,
      ...headers,
    },
    body: body === undefined ? new Uint8Array() : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  // The gateway answers 200 for itself, and puts the service's own status in a header.
  const status = Number(response.headers.get("x-lc")) || response.status;
  let answer: { code?: unknown; message?: unknown; result?: unknown } | null = null;
  try {
    answer = JSON.parse(text);
  } catch {
    // Not JSON: an error page from the gateway.
  }
  const code = Number(answer?.code ?? NaN);
  // Creating something answers 201.
  if (status < 300 && answer && code === 0) return answer.result as T;
  const reason = typeof answer?.message === "string" && answer.message ? answer.message : `HTTP ${status}`;
  throw new HomeError(reason, status, Number.isFinite(code) ? code : undefined);
}

/** Asks one of the services for something, and returns the `result` of its answer. */
export async function callHome<T>(client: Client, service: Service, path: string, request: HomeRequest = {}): Promise<T> {
  try {
    return await attempt<T>(client, service, path, request, false);
  } catch (error) {
    // LINE can end a token early.
    if (!(error instanceof HomeError) || (error.status !== 401 && error.status !== 403)) throw error;
    return await attempt<T>(client, service, path, request, true);
  }
}

// ---------- which home a chat has ----------

const HOME = /^[cro][0-9a-f]{32}$/;
/** The homes that chats with one friend have, by friend. */
const friendHomes = new WeakMap<Client, Promise<Map<string, string>>>();

async function loadFriendHomes(client: Client): Promise<Map<string, string>> {
  const { updated } = await callHome<{ updated?: { groupId?: string; userMid?: string }[] }>(
    client,
    "note",
    "/api/v57/otoaccount/sync.json",
    { query: { userMid: myMid(client) } },
  );
  return new Map((updated ?? []).flatMap(({ userMid, groupId }) => userMid && groupId ? [[userMid, groupId]] : []));
}

/**
 * Where a chat's notes and albums are kept: under the group's own id, or for a friend under an id
 * that exists once either side has made something. Null when there is nothing yet; `create` makes it.
 */
export async function homeOf(client: Client, chatId: string, create = false): Promise<string | null> {
  if (HOME.test(chatId)) return chatId;
  if (!/^u[0-9a-f]{32}$/.test(chatId)) throw new Error("這個聊天沒有記事本和相簿");
  let homes = friendHomes.get(client);
  if (!homes || !(await homes.catch(() => null))?.has(chatId)) {
    // The friend may have made something since.
    homes = loadFriendHomes(client);
    friendHomes.set(client, homes);
    homes.catch(() => friendHomes.delete(client));
  }
  const known = (await homes).get(chatId);
  if (known || !create) return known ?? null;
  const pair = { userMid: myMid(client), friendMid: chatId };
  const made = await callHome<{ groupId?: string }>(client, "note", "/api/v57/otoaccount/create.json", {
    method: "POST",
    query: pair,
    body: pair,
  });
  if (!made?.groupId) throw new Error("LINE 沒有建立這個聊天的記事本");
  (await homes).set(chatId, made.groupId);
  return made.groupId;
}
