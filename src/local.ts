// Per-account choices that only live on this computer: messages deleted here (LINE's 「刪除」 only
// removes a message from the device it is deleted on), per-chat notification settings, chats hidden
// or deleted from the chat list, and unread messages read here without telling LINE.

const MAX_HIDDEN = 5000;

let account = "";
let hidden = new Set<string>();
/** chat → true (no notifications) or false (notify even if LINE has the chat muted). */
let muted = new Map<string, boolean>();
/** chat → left out of the chat list until a message newer than this time arrives. */
let hiddenChats = new Map<string, number>();
/** chat → its messages up to and including this time were deleted on this computer. */
let clearedChats = new Map<string, number>();

/**
 * Read here with 傳送已讀 off, so LINE still counts the messages as unread: how many of LINE's count
 * were read here, and the time of the newest message then.
 */
interface ReadMark {
  count: number;
  time: number;
}
let readHere = new Map<string, ReadMark>();

const keys = {
  hidden: () => `hiddenMessages:${account}`,
  muted: () => `mutedChats:${account}`,
  hiddenChats: () => `hiddenChats:${account}`,
  clearedChats: () => `clearedChats:${account}`,
  readHere: () => `readHere:${account}`,
};

function read<T>(key: string, fallback: T): T {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    return (value ?? fallback) as T;
  } catch {
    return fallback;
  }
}

function readEntries<V>(key: string, valid: (value: unknown) => value is V): Map<string, V> {
  const value = read<unknown>(key, {});
  if (!value || typeof value !== "object" || Array.isArray(value)) return new Map();
  return new Map(Object.entries(value).filter((e): e is [string, V] => valid(e[1])));
}

const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isMark = (value: unknown): value is ReadMark =>
  !!value && typeof value === "object" && isTime((value as ReadMark).count) && isTime((value as ReadMark).time);

function save(key: string, map: Map<string, unknown>): void {
  localStorage.setItem(key, JSON.stringify(Object.fromEntries(map)));
}

export function loadLocal(accountMid: string): void {
  account = accountMid;
  const ids = read<unknown[]>(keys.hidden(), []);
  hidden = new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
  muted = readEntries(keys.muted(), (v): v is boolean => typeof v === "boolean");
  hiddenChats = readEntries(keys.hiddenChats(), isTime);
  clearedChats = readEntries(keys.clearedChats(), isTime);
  readHere = readEntries(keys.readHere(), isMark);
}

// ---------- messages ----------

export const isHidden = (messageId: string) => hidden.has(messageId);

export function hideMessage(messageId: string): void {
  hidden.add(messageId);
  // Oldest first in insertion order; keep the list from growing without end.
  const ids = [...hidden].slice(-MAX_HIDDEN);
  hidden = new Set(ids);
  localStorage.setItem(keys.hidden(), JSON.stringify(ids));
}

// ---------- notifications ----------

/** Whether to stay quiet about a chat: this computer's choice, else LINE's mute setting. */
export function isMuted(chatId: string, mutedInLine: boolean | undefined): boolean {
  return muted.get(chatId) ?? mutedInLine === true;
}

export function setMuted(chatId: string, value: boolean): void {
  muted.set(chatId, value);
  save(keys.muted(), muted);
}

// ---------- hidden and deleted chats ----------

/** Whether a chat shows in the chat list. A hidden chat comes back once a newer message arrives. */
export function isChatListed(chatId: string, lastTime: number): boolean {
  const until = hiddenChats.get(chatId);
  if (until === undefined) return true;
  if (lastTime <= until) return false;
  hiddenChats.delete(chatId);
  save(keys.hiddenChats(), hiddenChats);
  return true;
}

/** Leaves a chat out of the list until someone writes in it (like LINE's 隱藏). */
export function hideChat(chatId: string, lastTime: number): void {
  hiddenChats.set(chatId, lastTime);
  save(keys.hiddenChats(), hiddenChats);
}

export function unhideChat(chatId: string): void {
  if (hiddenChats.delete(chatId)) save(keys.hiddenChats(), hiddenChats);
}

/** Deletes a chat on this computer: hidden like 隱藏, and its messages up to now stay gone. */
export function deleteChat(chatId: string, lastTime: number): void {
  hideChat(chatId, lastTime);
  clearedChats.set(chatId, Math.max(lastTime, clearedChats.get(chatId) ?? 0));
  save(keys.clearedChats(), clearedChats);
}

/** Messages created at or before this time were deleted here, with the chat. */
export const clearedUpTo = (chatId: string): number | undefined => clearedChats.get(chatId);

// ---------- unread messages read here ----------

/**
 * The unread count to show for a chat: LINE's own count, less the messages already read here with
 * 傳送已讀 off (LINE keeps counting those, so they would come back with every refresh otherwise).
 */
export function unreadShown(chatId: string, unreadInLine: number, lastTime: number): number {
  const mark = readHere.get(chatId);
  if (!mark) return unreadInLine;
  if (unreadInLine === 0 || unreadInLine < mark.count) {
    // LINE's count went down, so the chat was read somewhere else since (on the phone, say).
    readHere.delete(chatId);
    save(keys.readHere(), readHere);
    return unreadInLine;
  }
  if (lastTime <= mark.time) {
    // Nothing new since it was read here: everything LINE counts has been seen.
    if (mark.count !== unreadInLine) {
      mark.count = unreadInLine;
      save(keys.readHere(), readHere);
    }
    return 0;
  }
  return unreadInLine - mark.count;
}

/** Remembers that a chat was read here up to `lastTime`, `unread` more messages than before. */
export function markReadHere(chatId: string, unread: number, lastTime: number): void {
  const mark = readHere.get(chatId);
  const next = { count: (mark?.count ?? 0) + Math.max(0, unread), time: Math.max(mark?.time ?? 0, lastTime) };
  if (mark && mark.count === next.count && mark.time === next.time) return;
  readHere.set(chatId, next);
  save(keys.readHere(), readHere);
}

/** LINE was told the chat is read, so its own count is right again. */
export function forgetReadHere(chatId: string): void {
  if (readHere.delete(chatId)) save(keys.readHere(), readHere);
}
