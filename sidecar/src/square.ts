// Communities (社群, "OpenChat"; LINE's code calls them squares). They live in a service of their own:
// the chat list comes from this account's events instead of a list, a chat's history is a list of
// events too, and people appear under a member id that is only valid in that community.
//
// To the UI they look like any other chat. This account's member id is replaced by its normal one,
// so 「我的訊息」, reactions and mentions need no special case there.

import type { Client } from "@evex/linejs";
import type { Message, SquareEvent, SquareMember, SquareMessage } from "@evex-dev/linejs-types";
import { emit as emitEvent, errorMessage, log } from "./io.ts";
import { cacheSent, readUpload } from "./media.ts";
import { CONTENT_TYPE_OF_UPLOAD, sendUpload } from "./send.ts";
import { isCurrent, myMid, requireClient } from "./session.ts";
import {
  type ChatSummary,
  type MemberInfo,
  mentionMetadata,
  type MessageItem,
  type ReactionItem,
  rememberName,
  stickerMetadata,
  toItem,
  uploadProgress,
} from "./talk.ts";
import type { PersonProfile } from "./people.ts";
import { field, requireDigits, requireString } from "./util.ts";

/** How often to ask for this account's events, with communities and without any. */
const POLL_MS = 5_000;
const POLL_EMPTY_MS = 60_000;
const POLL_MAX_MS = 60_000;
/** The open chat is asked at least this often: reactions and 收回 do not show in the account's events. */
const WATCH_MS = 12_000;
/** How long the chat list waits for the communities the first time. */
const START_WAIT_MS = 5_000;
/** LINE refuses more than 200 (somewhere below 500). */
const PAGE = 200;
/** After this many pages the app gives up catching up, and loads the chat anew. */
const CATCH_UP_PAGES = 40;
const HISTORY_PAGES = 6;
const MEMBER_PAGES = 10;
const MEMBER_BATCH = 100;
/** A message older than this when it arrives was missed (the computer slept): no notification. */
const QUIET_MS = 2 * 60_000;

const BACKWARD = 2;
const MESSAGE_ID = /^\d{6,24}$/;
export const isSquareChat = (chatId: unknown): chatId is string =>
  typeof chatId === "string" && /^m[0-9a-f]{32}$/i.test(chatId);
export const isSquareMember = (mid: unknown): mid is string => typeof mid === "string" && /^p[0-9a-f]{32}$/i.test(mid);

interface Room {
  id: string;
  squareMid: string;
  name: string;
  picture?: string;
  /** This account's member id here. */
  me: string;
  memberCount: number;
  unread: number;
  muted: boolean;
  lastText: string;
  lastTime: number;
  lastMessageId?: string;
  /** Up to where the chat's events have been read; empty until the chat is opened. */
  token?: string;
  /** message id → where it is in the chat's events, to load what came before it. */
  places: Map<string, string>;
  readers: Map<string, string>;
  /** The first catching up after the chat was opened: who has read what is known after it. */
  ready?: Promise<void>;
  syncing?: Promise<void>;
  /** Asked to sync while a sync was already running. */
  again?: boolean;
  syncedAt: number;
}

const big = (value: unknown): bigint => (MESSAGE_ID.test(String(value ?? "")) ? BigInt(String(value)) : 0n);

function hashPicture(hash: unknown, size = "/preview"): string | undefined {
  return typeof hash === "string" && /^[0-9A-Za-z_-]{8,200}$/.test(hash) ? `https://obs.line-scdn.net/${hash}${size}` : undefined;
}

const COUNTED = ["NICE", "LOVE", "FUN", "AMAZING", "SAD", "OMG"] as const;

/** LINE only says how many reacted, not who: the others go without a name. */
export function squareReactions(status: unknown, me: string): ReactionItem[] | undefined {
  if (!status || typeof status !== "object") return undefined;
  const out: ReactionItem[] = [];
  const counts = (field(status, "countByReactionType", 2) ?? {}) as Record<string, unknown>;
  const own = field(field(status, "myReaction", 3), "type", 1);
  const mine = typeof own === "number" ? COUNTED[own - 2] : COUNTED.find((kind) => kind === own);
  if (mine) out.push({ from: me, type: mine });
  COUNTED.forEach((type, i) => {
    let count = Math.min(9999, Number(counts[i + 2] ?? counts[type] ?? 0) || 0);
    if (type === mine) count--;
    for (; count > 0; count--) out.push({ from: "", type });
  });
  return out;
}

export class Squares {
  readonly client: Client;
  readonly me: string;
  #emit: (event: string, data: unknown) => void;
  #live: () => boolean;
  #rooms = new Map<string, Room>();
  #squares = new Map<string, { name: string; me: string }>();
  #members = new Map<string, MemberInfo>();
  #sync = "";
  #started?: Promise<void>;
  /** The list was shown without the communities, because LINE could not be reached. */
  #missing = false;
  #watched: string | null = null;

  constructor(client: Client, me: string, emit: (event: string, data: unknown) => void, live: () => boolean) {
    this.client = client;
    this.me = me;
    this.#emit = emit;
    this.#live = live;
  }

  get #api() {
    return this.client.base.square;
  }

  // ---------- the list ----------

  /** Reads which communities this account is in. Later calls wait for the first one. */
  start(): Promise<void> {
    this.#started ??= this.#load().catch((error) => {
      this.#started = undefined;
      this.#missing = true;
      throw error;
    });
    return this.#started;
  }

  async #load(): Promise<void> {
    let continuationToken: string | undefined;
    for (let page = 0; page < 30; page++) {
      const reply = await this.#api.fetchMyEvents({ limit: 100, ...(continuationToken && { continuationToken }) });
      for (const event of reply.events ?? []) this.#apply(event);
      this.#sync = reply.syncToken || this.#sync;
      continuationToken = reply.continuationToken || undefined;
      if (!continuationToken) break;
    }
    const rooms = [...this.#rooms.values()];
    // A few at a time.
    for (let i = 0; i < rooms.length; i += 4) await Promise.all(rooms.slice(i, i + 4).map((room) => this.#refresh(room)));
    log(`社群聊天室：${rooms.length} 個`);
    if (this.#missing) this.#emit("chats.changed", {});
    this.#missing = false;
  }

  summaries(): ChatSummary[] {
    return [...this.#rooms.values()].map((room) => this.#summary(room));
  }

  #summary(room: Room): ChatSummary {
    const square = this.#squares.get(room.squareMid)?.name;
    return {
      id: room.id,
      type: "SQUARE",
      name: room.name || square || "社群",
      community: square && square !== room.name ? square : undefined,
      picture: room.picture,
      unread: room.unread,
      muted: room.muted || undefined,
      memberCount: room.memberCount || undefined,
      lastText: room.lastText,
      lastTime: room.lastTime,
      lastMessageId: room.lastMessageId,
    };
  }

  /** The last message and the unread count, as LINE has them now. */
  async #refresh(room: Room): Promise<void> {
    try {
      const { squareChat, squareChatMember, squareChatStatus } = await this.#api.getSquareChat({ squareChatMid: room.id });
      this.#describe(room, squareChat, squareChatMember);
      this.#setStatus(room, squareChatStatus?.otherStatus);
      await this.#setLast(room, squareChatStatus?.lastMessage, squareChatStatus?.senderDisplayName);
    } catch (error) {
      log("無法取得社群聊天室的狀態：", errorMessage(error));
    }
  }

  #describe(room: Room, chat: unknown, member?: unknown): void {
    const name = field(chat, "name", 4);
    if (typeof name === "string" && name) room.name = name;
    room.picture = hashPicture(field(chat, "chatImageObsHash", 5)) ?? room.picture;
    const wanted = field(member, "notificationForMessage", 5);
    if (typeof wanted === "boolean") room.muted = !wanted;
  }

  #setStatus(room: Room, status: unknown): void {
    const count = Number(field(status, "memberCount", 1));
    const unread = Number(field(status, "unreadMessageCount", 2));
    if (count > 0) room.memberCount = count;
    if (unread >= 0) room.unread = unread;
  }

  async #setLast(room: Room, raw: SquareMessage | undefined, senderName?: string): Promise<MessageItem | undefined> {
    if (!raw?.message) return undefined;
    if (senderName && !this.#members.has(raw.message.from)) rememberName(raw.message.from, { name: senderName });
    const item = this.#item(room, raw);
    this.#touch(room, item);
    return item;
  }

  #touch(room: Room, item: MessageItem): void {
    if (big(item.id) < big(room.lastMessageId)) return;
    room.lastMessageId = item.id;
    room.lastTime = item.createdTime;
    room.lastText = item.preview;
  }

  // ---------- this account's events ----------

  /** Takes in one event; returns the room whose line in the list changed, or "list" for the list itself. */
  #apply(event: SquareEvent): Room | "list" | undefined {
    const payload = (event.payload ?? {}) as Partial<SquareEvent["payload"]>;
    const joined = payload.notifiedCreateSquareMember;
    if (joined?.square) {
      this.#squares.set(joined.square.mid, {
        name: joined.square.name,
        me: joined.squareMember?.squareMemberMid ?? "",
      });
      return undefined;
    }
    const created = payload.notifiedCreateSquareChatMember;
    if (created?.chat) {
      const { chat, chatMember, chatStatus } = created;
      if (gone(chatMember?.membershipState) || !alive(chat.state)) return undefined;
      const room: Room = this.#rooms.get(chat.squareChatMid) ?? {
        id: chat.squareChatMid,
        squareMid: chat.squareMid,
        name: "",
        me: chatMember?.squareMemberMid || this.#squares.get(chat.squareMid)?.me || "",
        memberCount: 0,
        unread: 0,
        muted: false,
        lastText: "",
        lastTime: 0,
        places: new Map(),
        readers: new Map(),
        syncedAt: 0,
      };
      this.#describe(room, chat, chatMember);
      this.#setStatus(room, chatStatus?.otherStatus);
      this.#rooms.set(room.id, room);
      return "list";
    }
    const renamed = payload.notifiedUpdateSquare;
    const square = renamed && this.#squares.get(renamed.squareMid);
    if (square) {
      square.name = renamed.square?.name || square.name;
      return "list";
    }
    const deleted = payload.notifiedDeleteSquareChat?.squareChat?.squareChatMid;
    if (deleted) return this.#rooms.delete(deleted) ? "list" : undefined;
    const kicked = payload.notifiedUpdateSquareMember?.squareMember;
    if (kicked) {
      if (this.#squares.get(kicked.squareMid)?.me !== kicked.squareMemberMid || !leftSquare(kicked.membershipState)) return undefined;
      for (const room of [...this.#rooms.values()]) if (room.squareMid === kicked.squareMid) this.#rooms.delete(room.id);
      return "list";
    }

    const changed = payload.notifiedUpdateSquareChat;
    const member = payload.notifiedUpdateSquareChatMember;
    const status = payload.notifiedUpdateSquareChatStatus;
    const left = payload.notifiedLeaveSquareChat;
    const chatMid = changed?.squareChatMid ?? member?.squareChatMid ?? status?.squareChatMid ?? left?.squareChatMid;
    const room = chatMid ? this.#rooms.get(chatMid) : undefined;
    if (!room) return undefined;
    if (changed) {
      if (!alive(changed.squareChat?.state)) return this.#rooms.delete(room.id) ? "list" : undefined;
      this.#describe(room, changed.squareChat);
    } else if (member) {
      if (member.squareChatMember?.squareMemberMid !== room.me) return undefined;
      if (gone(member.squareChatMember.membershipState)) return this.#rooms.delete(room.id) ? "list" : undefined;
      this.#describe(room, undefined, member.squareChatMember);
    } else if (status) this.#setStatus(room, status.statusWithoutMessage);
    else if (left?.squareMemberMid === room.me) return this.#rooms.delete(room.id) ? "list" : undefined;
    return room;
  }

  /** Keeps asking LINE for news, for as long as this account is logged in. */
  async run(sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))): Promise<void> {
    let wait = POLL_MS;
    while (true) {
      await sleep(wait);
      if (!this.#live()) return;
      try {
        await this.poll();
        wait = this.#rooms.size ? POLL_MS : POLL_EMPTY_MS;
      } catch (error) {
        if (!this.#live()) return;
        if (wait <= POLL_MS) log("無法取得社群的新動態，稍後再試：", errorMessage(error));
        wait = Math.min(POLL_MAX_MS, wait * 2);
      }
    }
  }

  async poll(): Promise<void> {
    await this.start();
    const changed = new Set<Room>();
    const news = new Map<Room, { raw: SquareMessage; name?: string }>();
    let list = false;
    for (let page = 0; page < 20; page++) {
      const { events, syncToken } = await this.#api.fetchMyEvents({ limit: 100, syncToken: this.#sync });
      for (const event of events ?? []) {
        const note = event.payload?.notificationMessage;
        const room = note && this.#rooms.get(note.squareChatMid);
        if (room) {
          if (note.squareMessage?.message) news.set(room, { raw: note.squareMessage, name: note.senderDisplayName });
          if (Number(note.unreadCount) >= 0) room.unread = Number(note.unreadCount);
          changed.add(room);
          continue;
        }
        const result = this.#apply(event);
        if (result === "list") list = true;
        else if (result) changed.add(result);
      }
      const same = !syncToken || syncToken === this.#sync;
      this.#sync = syncToken || this.#sync;
      if (same || !events?.length) break;
    }
    for (const room of changed) {
      if (!this.#rooms.has(room.id)) continue;
      if (room.token) {
        // Opened before: bring in everything, so nothing is missing between the messages it has.
        await this.#catchUp(room);
      } else {
        const latest = news.get(room);
        if (latest) await this.#announce(room, latest.raw, latest.name);
        else if (room.unread > 0) await this.#refresh(room);
      }
    }
    if (list) {
      for (const room of this.#rooms.values()) if (!room.lastTime) await this.#refresh(room);
      this.#emit("chats.changed", {});
    }
    for (const room of changed) if (this.#rooms.has(room.id)) this.#emit("chat", this.#summary(room));
    const watched = this.#watched ? this.#rooms.get(this.#watched) : undefined;
    if (watched?.token && Date.now() - watched.syncedAt >= WATCH_MS) await this.#catchUp(watched);
  }

  /** A new message in a chat that has not been opened: for the list and the notification. */
  async #announce(room: Room, raw: SquareMessage, senderName?: string): Promise<void> {
    if (big(raw.message.id) <= big(room.lastMessageId)) return;
    const item = await this.#setLast(room, raw, senderName);
    if (!item) return;
    if (!item.fromName) item.fromName = senderName;
    this.#emit("message", this.#arrived(item));
  }

  #arrived(item: MessageItem): MessageItem {
    return Date.now() - item.createdTime > QUIET_MS ? { ...item, quiet: true } : item;
  }

  // ---------- a chat's events ----------

  #room(chatId: string): Room {
    const room = this.#rooms.get(chatId);
    if (!room) throw new Error("找不到這個社群聊天室，可能已經退出了");
    return room;
  }

  #item(room: Room, square: SquareMessage, reactions?: unknown): MessageItem {
    const raw = square.message;
    const mine = raw.from === room.me;
    const taken = square.state !== undefined && !["SENT", 1].includes(square.state as string | number);
    const message = {
      ...raw,
      to: room.id,
      from: mine ? this.me : raw.from,
      contentMetadata: { ...raw.contentMetadata, ...(taken && { UNSENT: "true" }) },
    } as Message;
    const item = toItem(message, this.me, false, room.id);
    for (const mention of item.mentions ?? []) if (mention.mid === room.me) mention.mid = this.me;
    if (!item.unsent) item.reactions = squareReactions(reactions, this.me);
    if (!mine && !item.fromName && /^v/.test(raw.from)) item.fromName = "聊天機器人";
    return item;
  }

  /** The messages among some events, oldest first. */
  async #messages(room: Room, events: SquareEvent[]): Promise<MessageItem[]> {
    const found = events.flatMap((event) => {
      const entry = event.payload?.receiveMessage ?? event.payload?.sendMessage;
      // Answers in a thread belong to the thread, not to the chat.
      if (!entry?.squareMessage?.message || entry.threadMid) return [];
      if (event.syncToken) room.places.set(String(entry.squareMessage.message.id), event.syncToken);
      return [entry];
    });
    await this.#learn(found.map((entry) => entry.squareMessage.message.from).filter((mid) => mid !== room.me));
    return found
      .map((entry) => {
        const item = this.#item(room, entry.squareMessage, entry.messageReactionStatus);
        if (!item.fromName) item.fromName = entry.senderDisplayName || undefined;
        return item;
      })
      .sort((a, b) => a.createdTime - b.createdTime || (big(a.id) < big(b.id) ? -1 : 1));
  }

  /** Finds out the names and pictures of people not seen before. */
  async #learn(mids: string[]): Promise<void> {
    const missing = [...new Set(mids)].filter((mid) => isSquareMember(mid) && !this.#members.has(mid));
    for (let i = 0; i < missing.length; i += MEMBER_BATCH) {
      try {
        const { members } = await this.#api.getSquareMembers({ request: { mids: missing.slice(i, i + MEMBER_BATCH) } });
        for (const member of Object.values(members ?? {})) this.#know(member);
      } catch (error) {
        log("無法取得社群成員的名稱：", errorMessage(error));
      }
    }
  }

  #know(member: SquareMember): MemberInfo {
    const info = {
      mid: member.squareMemberMid,
      name: member.displayName || "成員",
      picture: hashPicture(member.profileImageObsHash),
    };
    this.#members.set(info.mid, info);
    rememberName(info.mid, info);
    return info;
  }

  async listMessages(chatId: string, count: number, before?: string): Promise<MessageItem[]> {
    await this.start();
    const room = this.#room(chatId);
    if (before) {
      const place = room.places.get(before);
      if (!place) throw new Error("找不到更早的訊息，請重新打開這個聊天");
      return await this.#older(room, place, count);
    }
    // Asked anew: start over, so what the UI has and what comes later fit together.
    await room.syncing?.catch(() => {});
    const reply = await this.#api.fetchSquareChatEvents({ squareChatMid: chatId, limit: PAGE });
    const events = reply.events ?? [];
    for (const event of events) this.#noteRead(room, event);
    let items = await this.#messages(room, events);
    const oldest = events.find((event) => event.syncToken && !event.payload?.notifiedMarkAsRead)?.syncToken;
    if (items.length < count && oldest) items = [...await this.#older(room, oldest, count - items.length), ...items];
    if (items.length) this.#touch(room, items[items.length - 1]);
    room.token = reply.syncToken;
    // Who has read what follows the messages, a page at a time.
    room.ready = this.#catchUp(room).catch((error) => log("無法取得社群的已讀狀態：", errorMessage(error)));
    return items;
  }

  /** At least `count` messages from before a place, if there are that many. */
  async #older(room: Room, place: string, count: number): Promise<MessageItem[]> {
    let items: MessageItem[] = [];
    for (let page = 0; page < HISTORY_PAGES && items.length < count; page++) {
      const { events } = await this.#api.fetchSquareChatEvents({
        squareChatMid: room.id,
        limit: 100,
        direction: BACKWARD,
        syncToken: place,
      });
      if (!events?.length) break;
      items = [...await this.#messages(room, events), ...items];
      // The newest comes first here.
      const next = events[events.length - 1].syncToken;
      if (!next || next === place) break;
      place = next;
    }
    return items;
  }

  /** Reads a chat's events up to now and tells the UI about them. */
  #catchUp(room: Room): Promise<void> {
    if (room.syncing) {
      room.again = true;
      return room.syncing;
    }
    room.syncing = (async () => {
      do {
        room.again = false;
        await this.#catchUpOnce(room);
      } while (room.again);
    })().finally(() => (room.syncing = undefined));
    return room.syncing;
  }

  async #catchUpOnce(room: Room): Promise<void> {
    for (let page = 0; page < CATCH_UP_PAGES; page++) {
      const { events, syncToken } = await this.#api.fetchSquareChatEvents({
        squareChatMid: room.id,
        limit: PAGE,
        syncToken: room.token,
      });
      const same = !syncToken || syncToken === room.token;
      room.token = syncToken || room.token;
      await this.#take(room, events ?? []);
      if (same || !events?.length) {
        room.syncedAt = Date.now();
        return;
      }
    }
    // Away for too long: loading the chat anew is less work than reading on.
    room.token = undefined;
    this.#emit("chat.reset", { chatId: room.id });
  }

  #noteRead(room: Room, event: SquareEvent): { chatId: string; reader: string; messageId: string } | undefined {
    const mark = event.payload?.notifiedMarkAsRead;
    if (!mark || mark.sMemberMid === room.me || !MESSAGE_ID.test(String(mark.messageId))) return undefined;
    if (big(mark.messageId) <= big(room.readers.get(mark.sMemberMid))) return undefined;
    room.readers.set(mark.sMemberMid, String(mark.messageId));
    return { chatId: room.id, reader: mark.sMemberMid, messageId: String(mark.messageId) };
  }

  async #take(room: Room, events: SquareEvent[]): Promise<void> {
    for (const item of await this.#messages(room, events)) {
      this.#touch(room, item);
      this.#emit("message", this.#arrived(item));
    }
    for (const { payload } of events) {
      const chatId = room.id;
      const destroyed = payload?.notifiedDestroyMessage?.messageId;
      if (destroyed) this.#emit("unsend", { chatId, messageId: String(destroyed) });
      const changed = payload?.mutateMessage?.squareMessage;
      if (changed?.message && !payload.mutateMessage.threadMid) {
        const item = this.#item(room, changed);
        if (item.unsent) this.#emit("unsend", { chatId, messageId: item.id });
        else this.#emit("message", { ...item, reactions: undefined, edited: true });
      }
      const status = payload?.notifiedUpdateMessageStatus;
      if (status && !status.threadMid) {
        const contents = field(status.messageStatus, "contents", 4);
        const reactions = squareReactions(field(contents, "messageReactionStatus", 1), this.me);
        if (reactions) this.#emit("reactions", { chatId, messageId: String(status.messageId), reactions });
      }
      const profile = payload?.notifiedUpdateSquareMemberProfile?.squareMember;
      if (profile && this.#members.has(profile.squareMemberMid)) this.#know(profile);
    }
    for (const event of events) {
      const read = this.#noteRead(room, event);
      // Until everything has been read once, the UI asks for all of it at once instead.
      if (read && room.syncedAt) this.#emit("read", read);
    }
  }

  async readState(chatId: string): Promise<{ readers: Record<string, string> }> {
    const room = this.#room(chatId);
    await room.ready;
    return { readers: Object.fromEntries(room.readers) };
  }

  /** The chat on screen, which is asked for news more often. */
  watch(chatId: string | null): void {
    this.#watched = chatId;
  }

  // ---------- people ----------

  async members(chatId: string): Promise<{ members: MemberInfo[] }> {
    const room = this.#room(chatId);
    const members: MemberInfo[] = [];
    let continuationToken: string | undefined;
    for (let page = 0; page < MEMBER_PAGES; page++) {
      const reply = await this.#api.getSquareChatMembers({ squareChatMid: chatId, limit: PAGE, continuationToken });
      for (const member of reply.squareChatMembers ?? []) {
        const info = this.#know(member);
        members.push(info.mid === room.me ? { ...info, mid: this.me } : info);
      }
      continuationToken = reply.continuationToken || undefined;
      if (!continuationToken) break;
    }
    return { members };
  }

  async profile(mid: string): Promise<PersonProfile> {
    const { squareMember } = await this.#api.getSquareMember({ squareMemberMid: mid });
    const info = this.#know(squareMember);
    const role = String(squareMember.role ?? "");
    return {
      ...info,
      fullPicture: hashPicture(squareMember.profileImageObsHash, ""),
      status: squareMember.selfIntroduction || undefined,
      community: role === "ADMIN" || role === "1" ? "管理員" : role === "CO_ADMIN" || role === "2" ? "共同管理員" : "社群成員",
    };
  }

  // ---------- sending ----------

  async #sent(room: Room, square: SquareMessage | undefined, fields: Partial<Message>): Promise<MessageItem> {
    if (!square?.message?.id) throw new Error("LINE 沒有回報訊息是否送出，請先看看聊天裡有沒有");
    const createdTime = Number(square.message.createdTime) || Date.now();
    const item = this.#item(room, {
      ...square,
      message: {
        ...square.message,
        ...fields,
        from: room.me,
        createdTime,
        deliveredTime: Number(square.message.deliveredTime) || createdTime,
      } as Message,
    });
    this.#touch(room, item);
    return item;
  }

  async send(
    chatId: string,
    fields: { text?: string; contentType?: "STICKER"; contentMetadata: Record<string, string> },
    relatedMessageId?: string,
  ): Promise<MessageItem> {
    const room = this.#room(chatId);
    const { createdSquareMessage } = await this.#api.sendMessage({ squareChatMid: chatId, relatedMessageId, ...fields });
    return await this.#sent(room, createdSquareMessage, {
      text: "",
      ...fields,
      contentType: fields.contentType ?? "NONE",
      ...(relatedMessageId && { relatedMessageId, messageRelationType: "REPLY" }),
    });
  }

  /** The newest messages of a chat, as plain messages, to find a file just sent among them. */
  async recent(chatId: string): Promise<Message[]> {
    const room = this.#room(chatId);
    const { events } = await this.#api.fetchSquareChatEvents({ squareChatMid: chatId, limit: 100 });
    const own = (from: string) => (from === room.me ? this.me : from);
    return (events ?? []).flatMap(({ payload }) => {
      const raw = (payload?.sendMessage ?? payload?.receiveMessage)?.squareMessage?.message;
      return raw ? [{ ...raw, to: chatId, from: own(raw.from) }] : [];
    });
  }

  async markRead(chatId: string, messageId: string): Promise<void> {
    const room = this.#room(chatId);
    await this.#api.markAsRead({ request: { squareChatMid: chatId, messageId } });
    if (big(messageId) >= big(room.lastMessageId)) room.unread = 0;
  }

  async react(chatId: string, messageId: string, reactionType: (typeof COUNTED)[number] | "UNDO"): Promise<void> {
    await this.#api.reactToMessage({
      request: { reqSeq: await this.client.base.getReqseq("sq"), squareChatMid: chatId, messageId, reactionType },
    });
  }

  async unsend(chatId: string, messageId: string): Promise<void> {
    await this.#api.unsendMessage({ squareChatMid: chatId, messageId });
  }
}

const gone = (state: unknown) => state !== undefined && state !== null && state !== "JOINED" && state !== 1;
/** Being asked to join, or having asked, is not membership either, but says nothing about leaving. */
const leftSquare = (state: unknown) => ["LEFT", "KICK_OUT", "BANNED", "DELETED", 4, 5, 6, 7].includes(state as string | number);
const alive = (state: unknown) => state === undefined || state === null || state === "ALIVE" || state === 0;

// ---------- the app's requests ----------

let current: Squares | null = null;

function squares(): Squares {
  const client = requireClient();
  if (current?.client !== client) {
    current = new Squares(client, myMid(client), emitEvent, () => isCurrent(client));
    void current.run();
  }
  return current;
}

/** The communities' chats. Trouble with them must not keep the other chats from showing. */
export async function listChats(): Promise<ChatSummary[]> {
  const mine = squares();
  let late = false;
  const start = mine.start().then(
    () => {
      if (late) emitEvent("chats.changed", {});
    },
    (error) => log("無法載入社群：", errorMessage(error)),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    start,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        late = true;
        resolve();
      }, START_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  return mine.summaries();
}

export const watch = (params: Record<string, unknown>): void =>
  current?.watch(isSquareChat(params.chatId) ? params.chatId : null);

export async function listMessages(params: Record<string, unknown>): Promise<MessageItem[]> {
  const count = Math.min(Math.max(Number(params.count) || 50, 1), 200);
  const before = (params.before as { id?: unknown } | undefined)?.id;
  return await squares().listMessages(requireString(params, "chatId"), count, before == null ? undefined : String(before));
}

export const chatMembers = (params: Record<string, unknown>) => squares().members(requireString(params, "chatId"));
export const readState = (params: Record<string, unknown>) => squares().readState(requireString(params, "chatId"));
export const profile = (params: Record<string, unknown>) => squares().profile(requireString(params, "mid"));

const replyOf = (params: Record<string, unknown>): string | undefined =>
  params.replyTo == null || params.replyTo === "" ? undefined : requireDigits(params, "replyTo");

export async function sendText(params: Record<string, unknown>): Promise<MessageItem> {
  const text = typeof params.text === "string" ? params.text : "";
  if (!text.trim()) throw new Error("訊息是空的");
  return await squares().send(
    requireString(params, "chatId"),
    { text, contentMetadata: mentionMetadata(params.mentions, text) },
    replyOf(params),
  );
}

export const sendSticker = (params: Record<string, unknown>): Promise<MessageItem> =>
  squares().send(
    requireString(params, "chatId"),
    { contentType: "STICKER", contentMetadata: stickerMetadata(params) },
    replyOf(params),
  );

export async function sendFile(params: Record<string, unknown>): Promise<MessageItem> {
  const mine = squares();
  const chatId = requireString(params, "chatId");
  const upload = await readUpload(params);
  if (upload.type === "file") throw new Error("社群只能傳圖片和影片，不能傳檔案");
  const sent = await sendUpload(mine.client, mine.me, chatId, upload, undefined, uploadProgress(params), () => mine.recent(chatId));
  const createdTime = Number(sent?.createdTime) || Date.now();
  await cacheSent(String(sent.id), upload);
  return toItem(
    {
      ...sent,
      from: mine.me,
      to: chatId,
      text: "",
      contentType: CONTENT_TYPE_OF_UPLOAD[upload.type],
      contentMetadata: { ...sent?.contentMetadata, FILE_NAME: upload.name, FILE_SIZE: String(upload.bytes.length) },
      createdTime,
      deliveredTime: Number(sent?.deliveredTime) || createdTime,
    } as Message,
    mine.me,
    false,
    chatId,
  );
}

export async function markRead(params: Record<string, unknown>): Promise<{ ok: true }> {
  await squares().markRead(requireString(params, "chatId"), requireDigits(params, "messageId"));
  return { ok: true };
}

export async function react(params: Record<string, unknown>): Promise<{ ok: true }> {
  const type = params.type == null ? "UNDO" : COUNTED.find((kind) => kind === params.type);
  if (!type) throw new Error("不支援這種反應");
  await squares().react(requireString(params, "chatId"), requireDigits(params, "messageId"), type);
  return { ok: true };
}

export async function unsend(params: Record<string, unknown>): Promise<{ ok: true }> {
  await squares().unsend(requireString(params, "chatId"), requireDigits(params, "messageId"));
  return { ok: true };
}
