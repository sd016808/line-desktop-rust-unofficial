// Chat list, message history, sending, and turning raw LINE messages into plain objects for the UI.

import type { Client } from "@evex/linejs";
import type { Message, MessageReactionType, Operation } from "@evex-dev/linejs-types";
import { emit, errorMessage, log } from "./io.ts";
import { cacheSent, MEDIA_KINDS, type MediaKind, readUpload, rememberRaw } from "./media.ts";
import { CONTENT_TYPE_OF_UPLOAD, sealedOrPlain, sendUpload } from "./send.ts";
import { myMid, pictureUrl, requireClient } from "./session.ts";
import { contentTypeName, field, listOf, requireDigits, requireString, toBigInt } from "./util.ts";

export type ChatKind = "USER" | "GROUP" | "ROOM" | "SQUARE" | "OTHER";

export interface ChatSummary {
  id: string;
  type: ChatKind;
  name: string;
  picture?: string;
  unread: number;
  /** Notifications turned off for this chat in LINE (groups; LINE gives no such flag here for friends). */
  muted?: boolean;
  /** A chat with an official account, where LINE allows fewer things (no 收回, for one). */
  official?: boolean;
  /** A community's chat (SQUARE) with a name of its own: the name of the community. */
  community?: string;
  memberCount?: number;
  lastText: string;
  lastTime: number;
  /** The newest message's id, for marking the chat read without opening it. */
  lastMessageId?: string;
}

export interface MediaInfo {
  kind: MediaKind;
  name?: string;
  size?: number;
  durationMs?: number;
}

export interface StickerInfo {
  packageId: string;
  stickerId: string;
  version: string;
  animated: boolean;
  /** Stickers with words: one text for the whole package ("name"), or one per message. */
  kind?: "name" | "message";
  /** LINE's id for the picture of the package's text ("name"). */
  nameText?: string;
  /** The words on this sticker ("message"); without them it shows its default words. */
  text?: string;
}

/** LINE's six reactions; OTHER is a paid (emoji pack) reaction or one newer than this app. */
export type ReactionKind = "NICE" | "LOVE" | "FUN" | "AMAZING" | "SAD" | "OMG" | "OTHER";

export interface ReactionItem {
  /** Empty when LINE does not say who, as in communities. */
  from: string;
  type: ReactionKind;
}

export interface Mention {
  start: number;
  end: number;
  mid?: string;
  all?: boolean;
}

/** A LINE emoji in `text`: the UTF-16 range it replaces (its text form) and its picture. */
export interface EmojiItem {
  start: number;
  end: number;
  url: string;
}

export interface LocationInfo {
  title?: string;
  address?: string;
  latitude: number;
  longitude: number;
}

export interface MemberInfo {
  mid: string;
  name: string;
  picture?: string;
}

/** A call in the chat's history, in words: 「語音通話」 and 「1:23」, 「未接來電」… */
export interface CallInfo {
  title: string;
  detail?: string;
  /** The two sides talked, so there is nothing left to notice. */
  answered?: boolean;
}

export interface MessageItem {
  id: string;
  chatId: string;
  from: string;
  fromName?: string;
  fromPicture?: string;
  isMine: boolean;
  contentType: string;
  text: string;
  preview: string;
  stickerUrl?: string;
  sticker?: StickerInfo;
  media?: MediaInfo;
  reactions?: ReactionItem[];
  /** How many have read it, when LINE includes that with the message. */
  readCount?: number;
  /** The message this one replies to. */
  replyTo?: string;
  /** @mentions in `text`, as UTF-16 offsets; `all` is @All. */
  mentions?: Mention[];
  emojis?: EmojiItem[];
  location?: LocationInfo;
  /** A shared contact (CONTACT messages). */
  contact?: { mid?: string; name?: string };
  call?: CallInfo;
  /** A card (FLEX message): its layout, as LINE's JSON. */
  flex?: string;
  /** A picture with places to click (RICH message): the picture's address and LINE's JSON. */
  rich?: { url: string; markup: string };
  decryptFailed?: boolean;
  /** Its sender took it back (收回). */
  unsent?: boolean;
  edited?: boolean;
  /** Arrived long after it was sent: no notification. */
  quiet?: boolean;
  createdTime: number;
  deliveredTime: number;
}

const PLACEHOLDERS: Record<string, string> = {
  IMAGE: "[圖片]",
  EXTIMAGE: "[圖片]",
  VIDEO: "[影片]",
  AUDIO: "[語音訊息]",
  STICKER: "[貼圖]",
  FILE: "[檔案]",
  PDF: "[檔案]",
  LOCATION: "[位置資訊]",
  CONTACT: "[聯絡資訊]",
  FLEX: "[訊息卡片]",
  GIFT: "[禮物]",
  MUSIC: "[音樂]",
  POSTNOTIFICATION: "[貼文通知]",
  CHATEVENT: "[聊天室通知]",
};

export const STICKER_CDN = "https://stickershop.line-scdn.net/stickershop/v1/sticker";
const STICON_CDN = "https://stickershop.line-scdn.net/sticonshop/v1/sticon";
const USER_MID = /^u[0-9a-f]{32}$/i;
/** Also the member ids of communities, which start with "p". */
const MENTION_MID = /^[up][0-9a-f]{32}$/i;

interface NameInfo {
  name: string;
  picture?: string;
  muted?: boolean;
  official?: boolean;
}

const names = new Map<string, NameInfo>();

/** Communities look up their members by themselves. */
export function rememberName(mid: string, { name, picture }: NameInfo): void {
  names.set(mid, { name, picture });
}

export function clearCaches(): void {
  names.clear();
  reportedOddNames = false;
}

function chatKind(mid: string): ChatKind {
  switch (mid[0]) {
    case "u":
      return "USER";
    case "c":
      return "GROUP";
    case "r":
      return "ROOM";
    default:
      return "OTHER";
  }
}

function fallbackName(mid: string): string {
  switch (chatKind(mid)) {
    case "GROUP":
      return "群組";
    case "ROOM":
      return "多人聊天室";
    default:
      return mid;
  }
}

/** The conversation a message belongs to, seen from this account. */
function chatIdOf(message: Message, me: string): string {
  const kind = chatKind(message.to ?? "");
  if (kind === "GROUP" || kind === "ROOM") return message.to;
  return message.from === me ? message.to : message.from;
}

async function decrypt(client: Client, raw: Message): Promise<{ message: Message; failed: boolean }> {
  let message = raw;
  if (raw?.contentMetadata?.e2eeVersion) {
    try {
      // Decrypts text and locations; media messages come back unchanged.
      message = await client.base.e2ee.decryptE2EEMessage(raw);
    } catch (error) {
      log("訊息解密失敗：", errorMessage(error));
      return { message: raw, failed: true };
    }
  }
  // An E2EE file keeps its name in the encrypted part; the UI wants it before downloading.
  const isFile = MEDIA_KINDS[contentTypeName(message.contentType)] === "file";
  if (isFile && message.chunks?.length && !message.contentMetadata?.FILE_NAME) {
    try {
      const { fileName } = await client.base.e2ee.decryptE2EEDataMessage(message);
      if (typeof fileName === "string" && fileName) {
        message.contentMetadata = { ...message.contentMetadata, FILE_NAME: fileName };
      }
    } catch (error) {
      log("無法讀取加密檔案的名稱：", errorMessage(error));
    }
  }
  return { message, failed: false };
}

/** LINE's id for the picture of a text: it becomes part of an address, so nothing else may pass. */
export const NAME_TEXT_ID = /^\d{1,4}\.[0-9A-Za-z_-]{8,400}$/;
/** What the phone allows on a message sticker. */
const STICKER_TEXT_MAX = 100;

function stickerInfo(meta: Record<string, string>): StickerInfo | undefined {
  const stickerId = meta.STKID;
  if (!stickerId || !/^\d+$/.test(stickerId)) return undefined;
  const option = meta.STKOPT ?? "";
  const kind = option === "CT" || meta.STK_MESSAGE ? "message" : option === "T" || meta.STK_IMG_TXT ? "name" : undefined;
  return {
    stickerId,
    packageId: /^\d+$/.test(meta.STKPKGID ?? "") ? meta.STKPKGID : "",
    version: meta.STKVER || "1",
    animated: option.includes("A"),
    ...(kind && { kind }),
    ...(kind === "name" && NAME_TEXT_ID.test(meta.STK_IMG_TXT ?? "") && { nameText: meta.STK_IMG_TXT }),
    ...(kind === "message" && meta.STK_MESSAGE && { text: meta.STK_MESSAGE.slice(0, 500) }),
  };
}

// MessageReactionType numbers 2–7; 0 (ALL) and 1 (UNDO) mean no reaction.
const PREDEFINED_REACTIONS: ReactionKind[] = ["NICE", "LOVE", "FUN", "AMAZING", "SAD", "OMG"];

/** The reaction a ReactionType holds, or null when it holds none (a reaction taken back). */
function reactionKind(value: unknown): ReactionKind | null {
  if (!value || typeof value !== "object" || !Object.keys(value).length) return null;
  const predefined = field(value, "predefinedReactionType", 1);
  if (typeof predefined === "string") {
    if ((PREDEFINED_REACTIONS as string[]).includes(predefined)) return predefined as ReactionKind;
    if (predefined === "UNDO" || predefined === "ALL") return null;
  } else if (typeof predefined === "number") {
    if (predefined >= 2 && predefined <= 7) return PREDEFINED_REACTIONS[predefined - 2];
    if (predefined <= 1) return null;
  }
  return "OTHER";
}

/** @mentions from contentMetadata.MENTION: {"MENTIONEES":[{"S":"0","E":"5","M":"u…"} or {…,"A":"1"}]}. */
function mentionsOf(meta: Record<string, string>, text: string): Mention[] | undefined {
  if (!meta.MENTION) return undefined;
  try {
    const parsed = JSON.parse(meta.MENTION) as { MENTIONEES?: Array<Record<string, unknown>> };
    const out: Mention[] = [];
    for (const m of parsed.MENTIONEES ?? []) {
      const start = Number(m.S);
      const end = Number(m.E);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length) {
        continue;
      }
      const mid = typeof m.M === "string" && MENTION_MID.test(m.M) ? m.M : undefined;
      out.push({ start, end, mid, all: String(m.A ?? "") === "1" || undefined });
    }
    return out.length ? out.sort((a, b) => a.start - b.start) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * LINE emoji from contentMetadata.REPLACE:
 * {"sticon":{"resources":[{"S":0,"E":6,"productId":"…","sticonId":"001","version":1}]}}.
 * The text keeps a text form of each emoji, such as "(love)", in that range.
 */
export function emojisOf(meta: Record<string, string>, text: string): EmojiItem[] | undefined {
  if (!meta.REPLACE) return undefined;
  try {
    return emojiItems(JSON.parse(meta.REPLACE)?.sticon?.resources, text);
  } catch {
    return undefined;
  }
}

/** The emoji a list of {S, E, productId, sticonId} describes. */
export function emojiItems(resources: unknown, text: string): EmojiItem[] | undefined {
  const out: EmojiItem[] = [];
  for (const r of Array.isArray(resources) ? resources : []) {
    const start = Number(r?.S);
    const end = Number(r?.E);
    const product = String(r?.productId ?? "");
    const id = String(r?.sticonId ?? "");
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length) {
      continue;
    }
    // They go into a URL path.
    if (!/^[0-9A-Za-z_-]{1,64}$/.test(product) || !/^[0-9A-Za-z_-]{1,32}$/.test(id)) continue;
    out.push({ start, end, url: `${STICON_CDN}/${product}/iPhone/${id}.png` });
  }
  return out.length ? out.sort((a, b) => a.start - b.start) : undefined;
}

/** contentMetadata.MENTION for the @mentions the UI marked in `text`. */
export function mentionMetadata(value: unknown, text: string): Record<string, string> {
  const mentionees: Array<Record<string, string>> = [];
  for (const m of Array.isArray(value) ? value.slice(0, 20) : []) {
    const start = Number(m?.start);
    const end = Number(m?.end);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length) {
      continue;
    }
    if (m?.all === true) mentionees.push({ S: String(start), E: String(end), A: "1" });
    else if (typeof m?.mid === "string" && MENTION_MID.test(m.mid)) {
      mentionees.push({ S: String(start), E: String(end), M: m.mid });
    }
  }
  return mentionees.length ? { MENTION: JSON.stringify({ MENTIONEES: mentionees }) } : {};
}

function locationOf(message: Message): LocationInfo | undefined {
  const loc = message.location as Partial<{ title: string; address: string; latitude: number; longitude: number }>;
  const latitude = Number(loc?.latitude);
  const longitude = Number(loc?.longitude);
  if (!loc || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return undefined;
  return { title: loc.title || undefined, address: loc.address || undefined, latitude, longitude };
}

/** 「3:07」, or 「1:03:07」 from an hour on. */
function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const two = (n: number) => String(Math.floor(n) % 60).padStart(2, "0");
  const minutes = seconds / 60;
  return minutes < 60
    ? `${Math.floor(minutes)}:${two(seconds)}`
    : `${Math.floor(minutes / 60)}:${two(minutes)}:${two(seconds)}`;
}

/** What a CALL message says. It comes from the one who called, so `mine` tells who that was. */
export function callInfo(meta: Record<string, string>, mine: boolean): CallInfo {
  // V, G and A stand for video, group and voice; group calls name their kind in a field of their own.
  const video = /^V/i.test(meta.GC_MEDIA_TYPE ?? meta.TYPE ?? "");
  const title = video ? "視訊通話" : "語音通話";
  const result = meta.RESULT ?? "";
  const duration = Number(meta.DURATION);
  if (duration > 0 || result === "NORMAL") return { title, detail: formatDuration(duration || 0), answered: true };
  // A group is told when a call starts and when it ends.
  if (meta.GC_EVT_TYPE) return { title: `群組${title}`, detail: meta.GC_EVT_TYPE === "S" ? "開始" : "結束" };
  if (/REJECT/.test(result)) return { title, detail: mine ? "對方拒接" : "已拒接" };
  if (/CANCEL/.test(result)) return { title, detail: mine ? "已取消" : "未接來電" };
  if (/^NO_/.test(result)) return { title, detail: mine ? "對方沒有接聽" : "未接來電" };
  return { title };
}

/** The text a message shows in the chat list, for types without plain text. */
function previewOf(contentType: string, meta: Record<string, string>, location?: LocationInfo): string {
  switch (contentType) {
    case "LOCATION":
      return location?.title ? `[位置資訊] ${location.title}` : "[位置資訊]";
    case "CONTACT":
      return meta.displayName ? `[聯絡資訊] ${meta.displayName}` : "[聯絡資訊]";
    case "STICKER":
      return meta.STK_MESSAGE ? `[貼圖] ${meta.STK_MESSAGE.replace(/\s+/g, " ").trim().slice(0, 100)}` : "[貼圖]";
  }
  // Official accounts' cards and other rich messages carry a text version.
  if (meta.ALT_TEXT) return meta.ALT_TEXT;
  return PLACEHOLDERS[contentType] ?? "[訊息]";
}

function reactionsOf(value: unknown): ReactionItem[] | undefined {
  const out: ReactionItem[] = [];
  for (const reaction of listOf(value)) {
    const from = field(reaction, "fromUserMid", 1);
    const type = reactionKind(field(reaction, "reactionType", 3));
    if (typeof from === "string" && type) out.push({ from, type });
  }
  return out.length ? out : undefined;
}

export function toItem(message: Message, me: string, failed: boolean, chatId?: string): MessageItem {
  const meta = (message.contentMetadata ?? {}) as Record<string, string>;
  // LINE keeps a message that was taken back in the history, with its old type (a picture stays an
  // IMAGE) but nothing in it: its file is gone.
  if (meta.UNSENT === "true") return unsentItem(message, me, chatId);
  const contentType = contentTypeName(message.contentType);
  const text = failed ? "" : (message.text ?? "");
  const kind = failed ? undefined : MEDIA_KINDS[contentType];
  if (kind) rememberRaw(message);
  const sticker = !failed && contentType === "STICKER" ? stickerInfo(meta) : undefined;
  const media: MediaInfo | undefined = kind
    ? {
      kind,
      name: meta.FILE_NAME || undefined,
      size: Number(meta.FILE_SIZE) || undefined,
      durationMs: Number(meta.DURATION) || undefined,
    }
    : undefined;

  const location = !failed && contentType === "LOCATION" ? locationOf(message) : undefined;
  const call = !failed && contentType === "CALL" ? callInfo(meta, message.from === me) : undefined;
  let preview: string;
  if (failed) preview = "[無法解密的訊息]";
  else if (contentType === "NONE") preview = text || "[訊息]";
  else if (kind === "file" && media?.name) preview = `[檔案] ${media.name}`;
  else if (call) preview = `[${call.title}]${call.detail ? ` ${call.detail}` : ""}`;
  else preview = previewOf(contentType, meta, location);

  const relation = String(message.messageRelationType ?? "");
  const replyTo = (relation === "REPLY" || relation === "3") && message.relatedMessageId
    ? String(message.relatedMessageId)
    : undefined;

  const createdTime = Number(message.createdTime ?? 0);
  const sender = names.get(message.from);
  const readCount = Number(message.readCount);
  return {
    id: String(message.id),
    chatId: chatId ?? chatIdOf(message, me),
    from: message.from,
    fromName: sender?.name,
    fromPicture: sender?.picture,
    isMine: message.from === me,
    contentType,
    text,
    preview,
    stickerUrl: sticker
      ? `${STICKER_CDN}/${sticker.stickerId}/android/${sticker.animated ? "sticker_animation.png" : "sticker.png"}`
      : undefined,
    sticker,
    media,
    reactions: reactionsOf(message.reactions),
    readCount: readCount > 0 ? readCount : undefined,
    replyTo,
    mentions: contentType === "NONE" ? mentionsOf(meta, text) : undefined,
    emojis: contentType === "NONE" ? emojisOf(meta, text) : undefined,
    location,
    contact: !failed && contentType === "CONTACT"
      ? { mid: meta.mid || undefined, name: meta.displayName || undefined }
      : undefined,
    call,
    flex: !failed && contentType === "FLEX" ? meta.FLEX_JSON || undefined : undefined,
    rich: !failed && contentType === "RICH" && meta.DOWNLOAD_URL && meta.MARKUP_JSON
      ? { url: meta.DOWNLOAD_URL, markup: meta.MARKUP_JSON }
      : undefined,
    decryptFailed: failed || undefined,
    createdTime,
    deliveredTime: Number(message.deliveredTime ?? 0) || createdTime,
  };
}

function unsentItem(message: Message, me: string, chatId?: string): MessageItem {
  const sender = names.get(message.from);
  const isMine = message.from === me;
  const createdTime = Number(message.createdTime ?? 0);
  return {
    id: String(message.id),
    chatId: chatId ?? chatIdOf(message, me),
    from: message.from,
    fromName: sender?.name,
    fromPicture: sender?.picture,
    isMine,
    contentType: "NONE",
    text: "",
    preview: isMine ? "你已收回訊息" : "已收回訊息",
    unsent: true,
    createdTime,
    deliveredTime: Number(message.deliveredTime ?? 0) || createdTime,
  };
}

/** The message we just sent, with what the send reply may leave out filled in. */
function echoOf(sent: Message | undefined, me: string, chatId: string, fields: Partial<Message>): Message {
  // The reply may omit the timestamp; without one the message would sort to the top.
  const createdTime = Number(sent?.createdTime) || Date.now();
  return {
    ...sent,
    ...fields,
    from: me,
    to: chatId,
    createdTime,
    deliveredTime: Number(sent?.deliveredTime) || createdTime,
  } as Message;
}

/** Runs `fn` over `items` with at most `limit` calls in flight, keeping the order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function resolveUsers(client: Client, mids: string[]): Promise<void> {
  const missing = [...new Set(mids)].filter((m) => m?.startsWith("u") && !names.has(m));
  for (let i = 0; i < missing.length; i += 100) {
    const batch = missing.slice(i, i + 100);
    try {
      const res = await client.base.relation.getContactsV3({ mids: batch });
      for (const r of res.responses ?? []) {
        if (!r?.targetUserMid) continue;
        const detail = r.targetProfileDetail;
        // userType BOT (2) is an official account.
        const userType = r.userType as unknown;
        names.set(r.targetUserMid, {
          // The name this account has given a friend comes first, as on the phone.
          name: r.friendDetail?.user?.overriddenName || detail?.profileName || r.targetUserMid,
          picture: pictureUrl(detail?.picturePath),
          official: userType === "BOT" || userType === 2 || undefined,
        });
      }
    } catch (error) {
      log("getContactsV3 失敗，改用 getContactsV2：", errorMessage(error));
      try {
        const res = await client.base.talk.getContactsV2({ mids: batch });
        for (const [mid, entry] of Object.entries(res.contacts ?? {})) {
          const contact = entry?.contact as
            | { displayName?: string; displayNameOverridden?: string; picturePath?: string; capableBuddy?: boolean }
            | undefined;
          names.set(mid, {
            name: contact?.displayNameOverridden || contact?.displayName || mid,
            picture: pictureUrl(contact?.picturePath),
            official: contact?.capableBuddy === true || undefined,
          });
        }
      } catch (error2) {
        log("無法取得聯絡人名稱：", errorMessage(error2));
      }
    }
  }
}

async function resolveGroups(client: Client, mids: string[]): Promise<void> {
  const missing = [...new Set(mids)].filter(
    (m) => (m?.startsWith("c") || m?.startsWith("r")) && !names.has(m),
  );
  for (let i = 0; i < missing.length; i += 100) {
    const batch = missing.slice(i, i + 100);
    try {
      const { chats } = await client.base.talk.getChats({
        chatMids: batch,
        withMembers: false,
        withInvitees: false,
      });
      for (const chat of chats ?? []) {
        names.set(chat.chatMid, {
          name: chat.chatName || fallbackName(chat.chatMid),
          picture: pictureUrl(chat.picturePath),
          muted: chat.notificationDisabled === true,
        });
      }
    } catch (error) {
      log("無法取得群組資訊：", errorMessage(error));
    }
  }
}

/** Names and pictures of people and groups, as far as LINE tells. */
export async function lookUp(
  client: Client,
  mids: string[],
): Promise<{ mid: string; name?: string; picture?: string }[]> {
  await Promise.all([resolveUsers(client, mids), resolveGroups(client, mids)]);
  return mids.map((mid) => {
    const info = names.get(mid);
    return { mid, name: info && info.name !== mid ? info.name : undefined, picture: info?.picture };
  });
}

let reportedOddNames = false;

/**
 * Logs which unusual code point ranges chat names use (never the names themselves), to find
 * out why some names show boxes instead of characters.
 */
function reportOddCharacters(chats: ChatSummary[]): void {
  if (reportedOddNames) return;
  const counts = new Map<string, number>();
  for (const chat of chats) {
    for (const ch of chat.name) {
      const cp = ch.codePointAt(0) ?? 0;
      let label = "";
      if (cp >= 0xe000 && cp <= 0xf8ff) label = "私用區 U+E000–F8FF";
      else if (cp >= 0xf0000) label = "私用區 U+F0000 以上";
      else if (cp === 0x25a1 || cp === 0xfffd) label = `U+${cp.toString(16).toUpperCase()}`;
      else if (cp >= 0x20000 && cp <= 0x3ffff) label = "CJK 擴充漢字";
      else if (cp >= 0x1d400 && cp <= 0x1d7ff) label = "數學字母符號";
      else if (cp >= 0x10000 && (cp < 0x1f000 || cp > 0x1faff)) label = `其他 U+${cp.toString(16).toUpperCase()}`;
      if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
    }
  }
  if (!counts.size) return;
  reportedOddNames = true;
  log("聊天名稱裡有特殊字元（只列範圍）：", [...counts].map(([k, n]) => `${k} ×${n}`).join("、"));
}

const newer = (a: string | undefined, b: string): string => (a && BigInt(a) > BigInt(b) ? a : b);

/**
 * How many messages in a chat are unread. LINE's own count can hold messages the phone does not
 * show as unread:
 * - Messages sent together (an official account's text and card) can have ids that run against their
 *   order. After reading up to the last one shown, LINE still counts those with a higher id.
 * - A call that was answered, until the chat is opened.
 */
export function unreadCount(inLine: number, seenId: string, last: MessageItem | undefined): number {
  if (!(inLine > 0) || !last) return Math.max(0, inLine || 0);
  if (MESSAGE_ID.test(seenId) && MESSAGE_ID.test(last.id) && BigInt(seenId) >= BigInt(last.id)) return 0;
  return last.call?.answered ? inLine - 1 : inLine;
}

export async function listChats(): Promise<ChatSummary[]> {
  const client = requireClient();
  const me = myMid(client);
  const res = await client.base.talk.getMessageBoxes({
    messageBoxListRequest: {
      activeOnly: true,
      messageBoxCountLimit: 100,
      withUnreadCount: true,
      lastMessagesPerMessageBoxCount: 1,
      unreadOnly: false,
    },
  });
  const boxes = res?.messageBoxes ?? [];
  const ids = boxes.map((box) => box.id);
  await Promise.all([resolveUsers(client, ids), resolveGroups(client, ids)]);

  const chats = await mapLimit(boxes, 8, async (box): Promise<ChatSummary> => {
    let lastText = "";
    let lastTime = Number(box.lastDeliveredMessageId?.deliveredTime ?? 0);
    const deliveredId = String(box.lastDeliveredMessageId?.messageId ?? "");
    let lastMessageId = MESSAGE_ID.test(deliveredId) ? deliveredId : undefined;
    const last = box.lastMessages?.[0];
    let lastItem: MessageItem | undefined;
    if (last) {
      const { message, failed } = await decrypt(client, last);
      const item = lastItem = toItem(message, me, failed, box.id);
      lastText = item.preview;
      lastTime = item.createdTime || lastTime;
      // The highest id, which is not always the last message's: marking it read covers them all.
      if (MESSAGE_ID.test(item.id)) lastMessageId = newer(lastMessageId, item.id);
    }
    const info = names.get(box.id);
    return {
      id: box.id,
      type: chatKind(box.id),
      name: info?.name ?? fallbackName(box.id),
      picture: info?.picture,
      unread: unreadCount(Number(box.unreadCount ?? 0), String(box.lastSeenMessageId ?? ""), lastItem),
      muted: info?.muted || undefined,
      official: info?.official || undefined,
      lastText,
      lastTime,
      lastMessageId,
    };
  });
  reportOddCharacters(chats);
  return chats.sort((a, b) => b.lastTime - a.lastTime);
}

/**
 * Every group this account is in, by name only. The chat list lacks the ones that have been silent
 * for long; with these, searching finds them.
 */
export async function allGroups(): Promise<ChatSummary[]> {
  const client = requireClient();
  const { memberChatMids } = await client.base.talk.getAllChatMids({
    request: { withMemberChats: true, withInvitedChats: false },
    syncReason: "INTERNAL",
  });
  const mids = memberChatMids ?? [];
  await resolveGroups(client, mids);
  return mids.flatMap((mid) => {
    const info = names.get(mid);
    if (!info) return [];
    const { name, picture, muted } = info;
    return [{ id: mid, type: chatKind(mid), name, picture, muted: muted || undefined, unread: 0, lastText: "", lastTime: 0 }];
  });
}

export async function listMessages(params: Record<string, unknown>): Promise<MessageItem[]> {
  const client = requireClient();
  const me = myMid(client);
  const chatId = requireString(params, "chatId");
  const count = Math.min(Math.max(Number(params.count) || 50, 1), 200);
  const before = params.before as { id?: unknown; deliveredTime?: unknown } | undefined;

  let raws: Message[];
  if (before && typeof before.id === "string") {
    raws = await client.base.talk.getPreviousMessagesV2WithRequest({
      request: {
        messageBoxId: chatId,
        endMessageId: {
          messageId: BigInt(before.id),
          deliveredTime: Number(before.deliveredTime) || 0,
        },
        messagesCount: count,
      },
    });
  } else {
    raws = await client.base.talk.getRecentMessagesV2({ messageBoxId: chatId, messagesCount: count });
  }

  const list = raws ?? [];
  await resolveUsers(client, list.map((m) => m.from));
  const items = await mapLimit(list, 8, async (raw) => {
    const { message, failed } = await decrypt(client, raw);
    return toItem(message, me, failed, chatId);
  });
  return items
    .filter((item) => item.id !== before?.id)
    .sort((a, b) => a.createdTime - b.createdTime || a.deliveredTime - b.deliveredTime);
}

/** The message being replied to, if the UI sent one. */
function replyTarget(params: Record<string, unknown>): string | undefined {
  return params.replyTo == null || params.replyTo === "" ? undefined : requireDigits(params, "replyTo");
}

function replyFields(relatedMessageId: string | undefined): Partial<Message> {
  return relatedMessageId
    ? { relatedMessageId, messageRelationType: "REPLY" } as Partial<Message>
    : {};
}

export async function sendText(params: Record<string, unknown>): Promise<MessageItem> {
  const client = requireClient();
  const me = myMid(client);
  const chatId = requireString(params, "chatId");
  const text = typeof params.text === "string" ? params.text : "";
  if (!text.trim()) throw new Error("訊息是空的");
  const relatedMessageId = replyTarget(params);
  // @mentions only mean something in groups.
  const contentMetadata = chatKind(chatId) === "USER" ? {} : mentionMetadata(params.mentions, text);

  const send = (e2ee: boolean) =>
    client.base.talk.sendMessage({ to: chatId, text, contentMetadata, relatedMessageId, e2ee });
  const sent = await sealedOrPlain(client, chatId, () => send(true), () => send(false));
  const echo = echoOf(sent, me, chatId, { text, contentType: "NONE", contentMetadata, ...replyFields(relatedMessageId) });
  return toItem(echo, me, false, chatId);
}

/** Everyone in a chat, with names and pictures: a group's members, or a friend and this account. */
export async function chatMembers(params: Record<string, unknown>): Promise<{ members: MemberInfo[] }> {
  const client = requireClient();
  const me = myMid(client);
  const chatId = requireString(params, "chatId");
  let mids: string[] = [];
  if (chatKind(chatId) === "USER") {
    mids = [chatId, me];
  } else {
    const { chats } = await client.base.talk.getChats({
      chatMids: [chatId],
      withMembers: true,
      withInvitees: false,
    });
    const extra = field(chats?.[0], "extra", 8);
    // Groups list members under groupExtra; older multi-person rooms under peerExtra.
    const memberMids = field(field(extra, "groupExtra", 1), "memberMids", 4) ??
      field(field(extra, "peerExtra", 2), "memberMids", 1);
    if (memberMids && typeof memberMids === "object") {
      mids = Object.keys(memberMids).filter((mid) => USER_MID.test(mid));
    }
    if (!mids.length) log("讀不到聊天室成員（欄位：", Object.keys((extra ?? {}) as object).join(",") || "無", "）");
  }
  await resolveUsers(client, mids);
  const members = mids.map((mid): MemberInfo => {
    const info = names.get(mid);
    return { mid, name: info?.name ?? (mid === me ? "我" : "成員"), picture: info?.picture };
  });
  return { members };
}

/** What a sticker message says about its sticker. */
export function stickerMetadata(params: Record<string, unknown>): Record<string, string> {
  const metadata: Record<string, string> = {
    STKID: requireDigits(params, "stickerId"),
    STKPKGID: requireDigits(params, "packageId"),
    STKVER: String(Math.max(1, Math.trunc(Number(params.version) || 1))),
    STKTXT: "[貼圖]",
  };
  if (params.kind === "name") {
    metadata.STKOPT = "T";
    const nameText = String(params.nameText ?? "");
    if (NAME_TEXT_ID.test(nameText)) metadata.STK_IMG_TXT = nameText;
  } else if (params.kind === "message") {
    metadata.STKOPT = "CT";
    const text = typeof params.text === "string" ? params.text.replace(/\r\n?/g, "\n").trim() : "";
    if (text.length > STICKER_TEXT_MAX) throw new Error(`貼圖上的文字最多 ${STICKER_TEXT_MAX} 個字`);
    if (text) metadata.STK_MESSAGE = text;
  } else if (params.animated === true) metadata.STKOPT = "A";
  return metadata;
}

export async function sendSticker(params: Record<string, unknown>): Promise<MessageItem> {
  const client = requireClient();
  const me = myMid(client);
  const chatId = requireString(params, "chatId");
  const contentMetadata = stickerMetadata(params);
  const relatedMessageId = replyTarget(params);
  // Stickers are not end-to-end encrypted, in the official apps either.
  const sent = await client.base.talk.sendMessage({
    to: chatId,
    contentType: "STICKER",
    contentMetadata,
    relatedMessageId,
    e2ee: false,
  });
  const echo = echoOf(sent, me, chatId, {
    text: "",
    contentType: "STICKER",
    contentMetadata,
    ...replyFields(relatedMessageId),
  });
  return toItem(echo, me, false, chatId);
}

/** Tells the UI how much of a file has gone out. */
export function uploadProgress(params: Record<string, unknown>): (sent: number, total: number) => void {
  const uploadId = typeof params.uploadId === "string" ? params.uploadId : "";
  let told = 0;
  return (sent, total) => {
    // A few times a second is enough, but the end must not be missed.
    if (!uploadId || (sent < total && Date.now() - told < 200)) return;
    told = Date.now();
    emit("upload", { uploadId, sent, total });
  };
}

/** Sends an image, video or file, end-to-end encrypted where the chat can use it. */
export async function sendFile(params: Record<string, unknown>): Promise<MessageItem> {
  const client = requireClient();
  const me = myMid(client);
  const chatId = requireString(params, "chatId");
  if (!/^[ucr]/.test(chatId)) throw new Error("這種聊天不能傳送檔案");
  const upload = await readUpload(params);
  const sent = await sendUpload(client, me, chatId, upload, undefined, uploadProgress(params));
  const echo = echoOf(sent, me, chatId, {
    text: "",
    contentType: CONTENT_TYPE_OF_UPLOAD[upload.type],
    contentMetadata: {
      ...(sent?.contentMetadata ?? {}),
      FILE_NAME: upload.name,
      FILE_SIZE: String(upload.bytes.length),
    },
  });
  await cacheSent(String(echo.id), upload);
  return toItem(echo, me, false, chatId);
}

export async function markRead(params: Record<string, unknown>): Promise<{ ok: true }> {
  const client = requireClient();
  await client.base.talk.sendChatChecked({
    seq: await client.base.getReqseq(),
    chatMid: requireString(params, "chatId"),
    lastMessageId: requireString(params, "messageId"),
  });
  return { ok: true };
}

let readStateChecked = false;

/** How far each other member has read a chat: their mid → the newest message id they have read. */
export async function readState(params: Record<string, unknown>): Promise<{ readers: Record<string, string> }> {
  const client = requireClient();
  const me = myMid(client);
  const chatId = requireString(params, "chatId");
  const reply: unknown = await client.base.talk.getMessageReadRange({ chatIds: [chatId] });
  const readers: Record<string, string> = {};
  for (const entry of listOf(reply)) {
    // ranges: member mid → the stretches of messages they have read.
    const ranges = field(entry, "ranges", 2);
    if (!ranges || typeof ranges !== "object") continue;
    for (const [mid, list] of Object.entries(ranges)) {
      if (mid === me) continue;
      let newest: bigint | null = null;
      for (const range of listOf(list)) {
        const end = toBigInt(field(range, "endMessageId", 2));
        if (end !== null && (newest === null || end > newest)) newest = end;
      }
      if (newest !== null) readers[mid] = String(newest);
    }
  }
  if (!readStateChecked) {
    readStateChecked = true;
    const entries = listOf(reply);
    const keys = entries[0] && typeof entries[0] === "object" ? Object.keys(entries[0]).join(",") : "無";
    log(`已讀資料：${entries.length} 筆，欄位 ${keys}，${Object.keys(readers).length} 人有已讀紀錄`);
  }
  return { readers };
}

/** Takes back (收回) one of this account's messages, for everyone in the chat. */
export async function unsend(params: Record<string, unknown>): Promise<{ ok: true }> {
  const client = requireClient();
  const messageId = requireDigits(params, "messageId");
  await client.base.talk.unsendMessage({ seq: await client.base.getReqseq(), messageId });
  return { ok: true };
}

/** Reacts to a message, or takes this account's reaction back when `type` is null. */
export async function react(params: Record<string, unknown>): Promise<{ ok: true }> {
  const client = requireClient();
  const messageId = requireDigits(params, "messageId");
  const type = params.type == null ? "UNDO" : String(params.type);
  if (type !== "UNDO" && !(PREDEFINED_REACTIONS as string[]).includes(type)) {
    throw new Error("不支援這種反應");
  }
  await client.base.talk.react({ id: BigInt(messageId), reaction: type as MessageReactionType });
  return { ok: true };
}

const NEW_MESSAGE = new Set(["SEND_MESSAGE", "RECEIVE_MESSAGE"]);
const EDITED_MESSAGE = new Set(["NOTIFIED_EDIT_MESSAGE", "EDIT_MESSAGE"]);
const MID = /^[ucr][0-9a-f]{32}$/i;
const MESSAGE_ID = /^\d{6,24}$/;
const shapesLogged = new Map<string, number>();

/**
 * Logs the layout of an operation's params the first few times a type arrives: what kind of value
 * each holds and the keys of any JSON, never the values. LINE does not document these.
 */
function logShape(type: string, op: Operation, me: string): void {
  const count = shapesLogged.get(type) ?? 0;
  if (count >= 3) return;
  shapesLogged.set(type, count + 1);
  const keysOf = (value: unknown, depth: number): string => {
    if (!value || typeof value !== "object") return "";
    const inner = Object.entries(value).map(([k, v]) => (depth > 0 ? k + keysOf(v, depth - 1) : k));
    return `{${inner.join(",")}}`;
  };
  const describe = (value: unknown): string => {
    const text = value == null ? "" : String(value);
    if (!text) return "空";
    if (text === me) return "自己";
    if (MID.test(text)) return `${text[0]}-mid`;
    if (MESSAGE_ID.test(text)) return "數字";
    if (text.startsWith("{")) {
      try {
        return `JSON${keysOf(JSON.parse(text), 1)}`;
      } catch {
        return "JSON?";
      }
    }
    return `文字(${text.length})`;
  };
  log(`${type}：param1=${describe(op.param1)} param2=${describe(op.param2)} param3=${describe(op.param3)}`);
}

function opParams(op: Operation): string[] {
  return [op.param1, op.param2, op.param3].map((p) => (p == null ? "" : String(p)));
}

interface ReactionEvent {
  chatId: string;
  messageId: string;
  from: string;
  type: ReactionKind | null;
}

/** Someone reacted to a message (NOTIFIED_SEND_REACTION) or this account did elsewhere (SEND_REACTION). */
function reactionEvent(type: string, op: Operation, me: string): ReactionEvent | null {
  const params = opParams(op);
  let info: Record<string, unknown> = {};
  for (const p of params) {
    if (!p.startsWith("{")) continue;
    try {
      info = JSON.parse(p) as Record<string, unknown>;
    } catch {
      // not JSON after all
    }
  }
  const messageId = [info.messageId, ...params]
    .map((v) => (v == null ? "" : String(v)))
    .find((v) => MESSAGE_ID.test(v));
  const others = params.filter((p) => MID.test(p) && p !== me);
  const userParam = others.find((p) => /^u/i.test(p));
  const from = type === "SEND_REACTION" ? me : userParam;
  // In a one-to-one chat the chat is the friend, and LINE may name this account as the chat.
  const chatMid = typeof info.chatMid === "string" && MID.test(info.chatMid) && info.chatMid !== me
    ? info.chatMid
    : undefined;
  const chatId = chatMid ?? others.find((p) => /^[cr]/i.test(p)) ?? userParam;
  if (!messageId || !from || !chatId) return null;
  return { chatId, messageId, from, type: reactionKind(info.curr ?? info.reactionType ?? null) };
}

/** Turns live operations from the event stream into events for the UI. */
export async function handleOperation(client: Client, op: Operation): Promise<void> {
  const type = String(op.type);
  const me = myMid(client);

  if (type === "NOTIFIED_READ_MESSAGE") {
    logShape(type, op, me);
    // param1: the chat (a group, or in a one-to-one chat the friend); param2: who read it;
    // param3: the newest message they have read.
    const [chat, reader, messageId] = opParams(op);
    const chatId = /^[cr]/i.test(chat) ? chat : reader;
    if (MID.test(reader) && reader !== me && MID.test(chatId) && MESSAGE_ID.test(messageId)) {
      emit("read", { chatId, reader, messageId });
    }
    return;
  }
  if (type === "SEND_CHAT_CHECKED") {
    // This account has read a chat (param1) up to a message (param2), here or on another device.
    const [chatId, messageId] = opParams(op);
    if (MID.test(chatId) && MESSAGE_ID.test(messageId)) emit("checked", { chatId, messageId });
    return;
  }
  if (type === "NOTIFIED_SEND_REACTION" || type === "SEND_REACTION") {
    logShape(type, op, me);
    const event = reactionEvent(type, op, me);
    if (event) emit("reaction", event);
    return;
  }
  if (type === "NOTIFIED_DESTROY_MESSAGE" || type === "DESTROY_MESSAGE") {
    // A message taken back (收回) by its sender.
    logShape(type, op, me);
    const params = opParams(op);
    const messageId = params.find((p) => MESSAGE_ID.test(p));
    const chatId = params.find((p) => MID.test(p) && p !== me) ?? "";
    if (messageId) emit("unsend", { chatId, messageId });
    return;
  }

  const isNew = NEW_MESSAGE.has(type);
  if ((!isNew && !EDITED_MESSAGE.has(type)) || !op.message) return;
  await resolveUsers(client, [op.message.from]);
  const { message, failed } = await decrypt(client, op.message);
  const item = toItem(message, me, failed);
  if (!isNew) item.edited = true;
  emit("message", item);
}
