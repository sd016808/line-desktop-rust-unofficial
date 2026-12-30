// Typed layer over the Tauri commands and events defined in src-tauri/src (lib.rs, sidecar.rs).
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface Profile {
  mid: string;
  displayName: string;
  picture?: string;
  /** The account's country, such as "TW". */
  region?: string;
}

export interface ChatSummary {
  id: string;
  type: "USER" | "GROUP" | "ROOM" | "SQUARE" | "OTHER";
  name: string;
  picture?: string;
  unread: number;
  /** Notifications turned off in LINE (groups only; LINE gives no such flag for friends here). */
  muted?: boolean;
  /** A chat with an official account, where LINE does not allow 收回. */
  official?: boolean;
  /** A community's chat (SQUARE) with a name of its own: the name of the community. */
  community?: string;
  memberCount?: number;
  lastText: string;
  lastTime: number;
  /** The newest message's id, for marking the chat read without opening it. */
  lastMessageId?: string;
}

export type MediaKind = "image" | "video" | "audio" | "file";

export interface PersonProfile {
  mid: string;
  name: string;
  /** Their own name, when this account has given them another. */
  ownName?: string;
  picture?: string;
  fullPicture?: string;
  cover?: string;
  status?: string;
  emojis?: EmojiItem[];
  me?: boolean;
  friend?: boolean;
  blocked?: boolean;
  official?: boolean;
  /** Someone in a community, known only there: what they are in it. */
  community?: string;
}

/** Someone in the friend list. */
export interface Friend {
  mid: string;
  name: string;
  /** Their own name, when this account has given them another. */
  ownName?: string;
  picture?: string;
  status?: string;
  favorite?: boolean;
  official?: boolean;
}

export interface Author {
  mid: string;
  name: string;
  picture?: string;
}

export interface NoteMedia {
  kind: "image" | "video";
  url: string;
  preview: string;
}

export interface NoteItem {
  id: string;
  author: Author;
  isMine: boolean;
  text: string;
  emojis?: EmojiItem[];
  media: NoteMedia[];
  stickers: string[];
  location?: string;
  likes: number;
  liked: boolean;
  comments: number;
  createdTime: number;
  updatedTime: number;
}

export interface NoteComment {
  id: string;
  author: Author;
  text: string;
  stickers: string[];
  media: NoteMedia[];
  createdTime: number;
}

export interface NoteCursor {
  postId: string;
  updatedTime: number;
}

export interface AlbumObject {
  objectId: string;
  shelf: string;
  video: boolean;
}

export interface AlbumItem {
  id: string;
  title: string;
  count: number;
  createdTime: number;
  updatedTime: number;
  recent: AlbumObject[];
}

export interface AlbumPhoto extends AlbumObject {
  id: string;
  from: string;
  createdTime: number;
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

/** A LINE emoji in a message's text: the UTF-16 range of its text form, and its picture. */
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

/** A call in the chat's history, in words: 「語音通話」 and 「1:23」, 「未接來電」… */
export interface CallInfo {
  title: string;
  detail?: string;
  /** The two sides talked, so there is nothing left to notice. */
  answered?: boolean;
}

export interface MemberInfo {
  mid: string;
  name: string;
  picture?: string;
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
  edited?: boolean;
  /** Arrived long after it was sent: no notification. */
  quiet?: boolean;
  createdTime: number;
  deliveredTime: number;
  /** The sender took it back (收回). */
  unsent?: boolean;
  /** UI only: still being sent. */
  pending?: boolean;
  /** UI only: why sending failed. */
  failed?: string;
  /** UI only: a pasted picture shown while it uploads. */
  localUrl?: string;
}

/** A downloaded message file in the cache folder (see sidecar/src/media.ts). */
export interface MediaFile {
  path: string;
  name: string;
  size: number;
  mime: string;
}

export interface OwnedPackage {
  packageId: string;
  name: string;
  version: number;
  /** Stickers with words of their own; see StickerInfo. */
  kind?: "name" | "message";
  /** The package's text and LINE's id for its picture ("name"), once set on the phone. */
  plainText?: string;
  nameText?: string;
}

export interface PackageDetail {
  packageId: string;
  title: string;
  version: number;
  animated: boolean;
  sound: boolean;
  stickers: string[];
  /** What message stickers say when nothing else is typed, by sticker id. */
  defaultTexts: Record<string, string>;
}

export interface RestoreResult {
  loggedIn: boolean;
  profile?: Profile;
  /** Restoring failed; retrying may help (for example after a network error). */
  error?: string;
  /** Information for the user; retrying will not help. */
  notice?: string;
}

/** Where a call is: see sidecar/src/call.ts, which these types mirror. */
export type CallPhase = "calling" | "ringing" | "incoming" | "connecting" | "active" | "ended";

export interface Person {
  mid: string;
  name?: string;
  picture?: string;
}

export interface CallState {
  id: string;
  /** The other person, or the group. */
  peer: string;
  name?: string;
  picture?: string;
  /** A group's call. Nobody has to answer it: everyone in the group can join while it goes on. */
  group?: boolean;
  /** Who is in the group's call, this account included; unknown at first. */
  members?: Person[];
  outgoing: boolean;
  phase: CallPhase;
  /** Once ended: why, unless someone simply hung up. */
  message?: string;
}

/** A group's call, seen from outside. */
export interface GroupCall {
  online: boolean;
  video: boolean;
  members: Person[];
}

/** Sound from the other side: 20 ms Opus packets in base64, from `at` on their clock (48 kHz). */
export interface CallSound {
  id: string;
  at: number;
  frames: string[];
}

/** A call that came in but cannot be answered here. */
export interface MissedCall {
  peer: string;
  name?: string;
  picture?: string;
  why: "busy" | "unsupported" | "failed";
  /** An invitation to the call of this group: it can be joined, but not answered. */
  group?: string;
}

export type LineEvent =
  | { event: "ready"; data: { pid: number } }
  | { event: "login.qr"; data: { url: string } }
  | { event: "login.pincode"; data: { pincode: string } }
  | { event: "login.success"; data: { profile: Profile } }
  | { event: "login.failed"; data: { message: string; resumable?: boolean } }
  | { event: "session.expired"; data: { message: string } }
  | { event: "message"; data: MessageItem }
  /** How much of a file has gone out; `uploadId` is the one `messages.sendFile` was given. */
  | { event: "upload"; data: { uploadId: string; sent: number; total: number } }
  /** `reader` has read `chatId` up to and including `messageId`. */
  | { event: "read"; data: { chatId: string; reader: string; messageId: string } }
  /** This account has read `chatId` up to `messageId`, here or on another device such as the phone. */
  | { event: "checked"; data: { chatId: string; messageId: string } }
  /** `from` reacted to a message (`type`), or took the reaction back (`type` null). */
  | { event: "reaction"; data: { chatId: string; messageId: string; from: string; type: ReactionKind | null } }
  /** Every reaction to a message, where LINE only tells how many there are. */
  | { event: "reactions"; data: { chatId: string; messageId: string; reactions: ReactionItem[] } }
  /** A chat's line in the list, as it is now. */
  | { event: "chat"; data: ChatSummary }
  /** Chats have been added or removed. */
  | { event: "chats.changed"; data: Record<string, never> }
  /** Too much was missed in a chat: its messages have to be loaded again. */
  | { event: "chat.reset"; data: { chatId: string } }
  /** A message was taken back by its sender. `chatId` can be empty when LINE does not say. */
  | { event: "unsend"; data: { chatId: string; messageId: string } }
  | { event: "call.state"; data: CallState }
  | { event: "call.audio"; data: CallSound }
  | { event: "call.missed"; data: MissedCall };

/** Calls a sidecar method (see sidecar/src/main.ts for the list). */
export function request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
  return invoke<T>("line_request", { method, params });
}

/** Tells the sidecar something that needs no answer, such as the sound of a call. */
export function sendNotice(method: string, params: Record<string, unknown>): void {
  invoke("line_notify", { method, params }).catch((e) => console.warn(`${method} failed`, e));
}

export function restartSidecar(): Promise<void> {
  return invoke<void>("line_restart");
}

export function onLineEvent(handler: (event: LineEvent) => void): Promise<UnlistenFn> {
  return listen<LineEvent>("line://event", (e) => handler(e.payload));
}

export function onSidecarExit(handler: (code: number | null) => void): Promise<UnlistenFn> {
  return listen<{ code: number | null }>("line://exit", (e) => handler(e.payload.code));
}

export function onSidecarLog(handler: (line: string) => void): Promise<UnlistenFn> {
  return listen<string>("line://log", (e) => handler(e.payload));
}
