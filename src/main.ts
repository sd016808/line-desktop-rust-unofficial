import QRCode from "qrcode";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  type CallInfo,
  type ChatSummary,
  type EmojiItem,
  type Friend,
  type LineEvent,
  type MemberInfo,
  type Mention,
  type MediaKind,
  type MessageItem,
  type Profile,
  type ReactionItem,
  type ReactionKind,
  type RestoreResult,
  type StickerInfo,
  onLineEvent,
  onSidecarExit,
  onSidecarLog,
  request,
  sendNotice,
  restartSidecar,
} from "./api";
import {
  clearMediaState,
  closeViewer,
  initViewer,
  knownUrl,
  loadMedia,
  openViewer,
  saveMessageFile,
  streamUrl,
} from "./media";
import { callSettings, dropCall, inCall, initCalls, onCallSound, onCallState, onMissedCall, setRing, startCall } from "./call";
import { chooseDevices } from "./call-devices";
import { closeDialogs, pickFromList } from "./dialog";
import { initAlbums, openAlbums } from "./albums";
import { avatar, byId, el, errText, formatDuration, formatSize, icon, ICONS } from "./dom";
import { type CardHost, flexCard, imageMap } from "./flex";
import { checkForUpdate, initUpdates, setAutoUpdate, updateSettings } from "./update";
import { pickChat } from "./forward";
import { initGroupCall, refreshGroupCall, runningCall, watchGroupCall } from "./group-call";
import {
  clearedUpTo,
  deleteChat,
  forgetReadHere,
  hideChat,
  hideMessage,
  isChatListed,
  isHidden,
  isMuted,
  loadLocal,
  markReadHere,
  setMuted,
  unhideChat,
  unreadShown,
} from "./local";
import { MentionPicker, type MentionTarget } from "./mention";
import { closeMenu, type MenuItem, showMenu } from "./menu";
import { flashTaskbar, notify, notifyAboutApp, notifySettings, setNotifySetting, showUnread } from "./notify";
import { initNotes, openNotes } from "./notes";
import { FriendList, friendMatches, friendRow, personRow } from "./friends";
import { isPinned, loadPins, sortChats, togglePin } from "./pins";
import { initProfiles, openProfile } from "./profile";
import { ChatSearch } from "./search";
import { stickerImage, stickerView } from "./sticker-text";
import { StickerPicker } from "./stickers";
import { initTray, setCloseToTray, traySettings } from "./tray";
import { askQuality, cancelVideo, forgetVideo, type Shrink, shrinkVideo } from "./video";

const PAGE_SIZE = 50;
/** Messages from one sender within this gap share one avatar and name. */
const GROUP_GAP_MS = 5 * 60_000;
const MAX_PASTE_BYTES = 20 * 1024 * 1024;
/** 全部已讀 tells LINE about one chat at a time, this far apart, instead of all at once. */
const MARK_ALL_GAP_MS = 150;
/**
 * How long LINE lets a message be taken back (收回): an hour for accounts in Japan, Taiwan and
 * Thailand, a day elsewhere. LINE Premium allows seven days, which this app cannot tell; an
 * account whose region is unknown gets the shorter time.
 */
function unsendWindowMs(): number {
  const region = state.profile?.region;
  return !region || ["JP", "TW", "TH"].includes(region) ? 60 * 60_000 : 24 * 60 * 60_000;
}

// LINE's six reactions, drawn with standard emoji.
const REACTIONS: { type: Exclude<ReactionKind, "OTHER">; emoji: string; label: string }[] = [
  { type: "NICE", emoji: "👍", label: "讚" },
  { type: "LOVE", emoji: "❤️", label: "愛心" },
  { type: "FUN", emoji: "😆", label: "好好笑" },
  { type: "AMAZING", emoji: "😮", label: "好驚訝" },
  { type: "SAD", emoji: "😢", label: "好難過" },
  { type: "OMG", emoji: "😱", label: "天啊" },
];
const REACTION_EMOJI: Record<ReactionKind, string> = {
  NICE: "👍",
  LOVE: "❤️",
  FUN: "😆",
  AMAZING: "😮",
  SAD: "😢",
  OMG: "😱",
  OTHER: "✨", // paid emoji reactions, which this app cannot draw yet
};

/** A message LINE has accepted (local ones waiting to send have ids like "local-3"). */
const isSentId = (id: string) => /^\d{1,24}$/.test(id);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const ui = {
  banner: byId("banner"),
  bannerText: byId("banner-text"),
  bannerBtn: byId<HTMLButtonElement>("banner-btn"),
  loginView: byId("login-view"),
  qrBox: byId("qr-box"),
  pinBox: byId("pin-box"),
  pinCode: byId("pin-code"),
  loginStatus: byId("login-status"),
  loginBtn: byId<HTMLButtonElement>("login-btn"),
  retryBtn: byId<HTMLButtonElement>("retry-btn"),
  riskBox: byId("risk-box"),
  riskCheck: byId<HTMLInputElement>("risk-check"),
  mainView: byId("main-view"),
  meAvatar: byId("me-avatar"),
  meName: byId("me-name"),
  refreshBtn: byId<HTMLButtonElement>("refresh-btn"),
  settingsBtn: byId<HTMLButtonElement>("settings-btn"),
  logoutBtn: byId<HTMLButtonElement>("logout-btn"),
  search: byId<HTMLInputElement>("chat-search"),
  readToggle: byId<HTMLInputElement>("read-toggle"),
  markAllRead: byId<HTMLButtonElement>("mark-all-read"),
  chatList: byId<HTMLUListElement>("chat-list"),
  listStatus: byId("list-status"),
  tabChats: byId<HTMLButtonElement>("tab-chats"),
  tabFriends: byId<HTMLButtonElement>("tab-friends"),
  chatTools: byId("chat-tools"),
  friendList: byId<HTMLUListElement>("friend-list"),
  friendStatus: byId("friend-status"),
  chatHeader: byId("chat-header"),
  messages: byId("messages"),
  searchBar: byId("search-bar"),
  searchInput: byId<HTMLInputElement>("search-input"),
  searchCount: byId("search-count"),
  searchPrev: byId<HTMLButtonElement>("search-prev"),
  searchNext: byId<HTMLButtonElement>("search-next"),
  searchMore: byId<HTMLButtonElement>("search-more"),
  searchClose: byId<HTMLButtonElement>("search-close"),
  jumpBottom: byId<HTMLButtonElement>("jump-bottom"),
  jumpCount: byId("jump-count"),
  replyBar: byId("reply-bar"),
  replyTo: byId("reply-to"),
  replySnippet: byId("reply-snippet"),
  replyCancel: byId<HTMLButtonElement>("reply-cancel"),
  stickerPanel: byId("sticker-panel"),
  stickerTabs: byId("sticker-tabs"),
  stickerGrid: byId("sticker-grid"),
  composer: byId<HTMLFormElement>("composer"),
  stickerBtn: byId<HTMLButtonElement>("sticker-btn"),
  attachBtn: byId<HTMLButtonElement>("attach-btn"),
  input: byId<HTMLTextAreaElement>("composer-input"),
  mentionPopup: byId("mention-popup"),
  dropOverlay: byId("drop-overlay"),
  viewer: byId("viewer"),
  viewerTitle: byId("viewer-title"),
  viewerBody: byId("viewer-body"),
  viewerSave: byId<HTMLButtonElement>("viewer-save"),
  viewerClose: byId<HTMLButtonElement>("viewer-close"),
  toast: byId("toast"),
};

// ---------- state ----------

const state = {
  profile: null as Profile | null,
  chats: [] as ChatSummary[],
  activeChatId: null as string | null,
  messages: new Map<string, MessageItem[]>(),
  hasOlder: new Map<string, boolean>(),
  drafts: new Map<string, string>(),
  lastReadSent: new Map<string, string>(),
  /** How far this account has read each chat, on any of its devices, as LINE reported it. */
  checkedUpTo: new Map<string, bigint>(),
  /** chat → member → the newest message id that member has read. */
  readers: new Map<string, Map<string, bigint>>(),
  /** chat → the message being replied to. */
  replies: new Map<string, MessageItem>(),
  /** chat → its members (groups), loaded when the chat is first opened. */
  members: new Map<string, MemberInfo[]>(),
  /** The first message that was unread when the open chat was opened, marked with a divider. */
  unreadFrom: null as string | null,
  /** New messages that arrived while scrolled up in the open chat. */
  unseenBelow: 0,
  loadingOlder: false,
  filter: "",
  /** Every group, by name, for the search: LINE's list lacks those that have been silent for long. */
  groups: null as ChatSummary[] | null,
  friends: null as Friend[] | null,
  friendsError: "",
  tab: "chats" as "chats" | "friends",
  sendReadReceipts: localStorage.getItem("sendReadReceipts") !== "false",
};

const picker = new StickerPicker(
  { panel: ui.stickerPanel, tabs: ui.stickerTabs, grid: ui.stickerGrid },
  (sticker) => void sendSticker(sticker),
);

/** Groups and the older multi-person rooms: they can be called, and have notes and albums. */
const isGroupChat = (chatId: string) => /^[cr]/.test(chatId);
/** A community's chat (社群). */
const isSquare = (chatId: string) => chatId.startsWith("m");
/** Chats with member lists. */
const hasMembers = (chatId: string) => isGroupChat(chatId) || isSquare(chatId);

/** Who can be @mentioned in the open chat: @All, then the other members (groups only). */
function mentionTargets(): MentionTarget[] | null {
  const chatId = state.activeChatId;
  if (!chatId || !hasMembers(chatId)) return null;
  const members = state.members.get(chatId);
  if (!members) return null;
  const others = members
    .filter((m) => m.mid !== state.profile?.mid)
    .sort((a, b) => a.name.localeCompare(b.name, "zh-TW"));
  // In a community only its admins may do that.
  if (isSquare(chatId)) return others;
  return [{ all: true, name: "All", detail: "提及所有成員" }, ...others];
}

const mentionPicker = new MentionPicker(ui.input, ui.mentionPopup, {
  targets: mentionTargets,
  avatar: (name, picture) => avatar(name, picture, "small"),
  anchor: () => {
    // Just above whatever sits on top of the text box (reply bar, sticker panel or composer).
    const pane = ui.composer.parentElement?.getBoundingClientRect();
    const top = Math.min(
      ...[ui.stickerPanel, ui.replyBar, ui.composer].filter((e) => !e.hidden).map((e) => e.getBoundingClientRect().top),
    );
    const left = ui.input.getBoundingClientRect().left - (pane?.left ?? 0);
    return { left: Math.max(8, left), bottom: (pane?.bottom ?? top) - top + 6 };
  },
});

/** A chat's messages, without the ones deleted on this computer (one by one, or with the chat). */
function visibleMessages(chatId: string): MessageItem[] {
  const cleared = clearedUpTo(chatId);
  return (state.messages.get(chatId) ?? []).filter(
    (m) => !isHidden(m.id) && (cleared === undefined || m.pending || m.createdTime > cleared),
  );
}

/** Whether a chat may have older messages to load, after `batch` came back from LINE. */
function mayHaveOlder(chatId: string, batch: MessageItem[], full: boolean): boolean {
  if (!full) return false;
  // A chat deleted here: everything from before the deletion stays gone.
  const cleared = clearedUpTo(chatId);
  return cleared === undefined || !batch.some((m) => m.createdTime <= cleared);
}

const search = new ChatSearch(
  {
    bar: ui.searchBar,
    input: ui.searchInput,
    count: ui.searchCount,
    prev: ui.searchPrev,
    next: ui.searchNext,
    more: ui.searchMore,
    close: ui.searchClose,
  },
  {
    activeChatId: () => state.activeChatId,
    messages: visibleMessages,
    hasOlder: (chatId) => state.hasOlder.get(chatId) === true,
    loadOlder: (chatId) => fetchOlder(chatId),
    render: () => rerenderKeepingScroll(),
    scrollTo: (messageId) => scrollToMessage(messageId),
    toast: (text) => toast(text),
  },
);

function resetState() {
  state.profile = null;
  state.chats = [];
  state.activeChatId = null;
  state.messages.clear();
  state.hasOlder.clear();
  state.drafts.clear();
  state.lastReadSent.clear();
  state.checkedUpTo.clear();
  state.readers.clear();
  state.replies.clear();
  state.members.clear();
  state.groups = null;
  state.friends = null;
  state.friendsError = "";
  friendsLoadedAt = 0;
  ui.search.value = state.filter = "";
  showTab("chats");
  state.unreadFrom = null;
  state.unseenBelow = 0;
  dropCall();
  closeDialogs();
  watchGroupCall(null);
  search.close();
  mentionPicker.close();
  clearMediaState();
  closeViewer();
  closeMenu();
  picker.close();
  ui.chatList.replaceChildren();
  ui.chatHeader.replaceChildren();
  ui.messages.replaceChildren();
  ui.composer.hidden = true;
  ui.input.value = "";
  ui.replyBar.hidden = true;
  ui.jumpBottom.hidden = true;
  showUnread(0);
}

// ---------- formatting ----------

const timeFmt = new Intl.DateTimeFormat("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false });
const dateFmt = new Intl.DateTimeFormat("zh-TW", { month: "numeric", day: "numeric" });
const dayFmt = new Intl.DateTimeFormat("zh-TW", {
  year: "numeric",
  month: "long",
  day: "numeric",
  weekday: "short",
});

function shortTime(ms: number): string {
  if (!ms) return "";
  const date = new Date(ms);
  return date.toDateString() === new Date().toDateString() ? timeFmt.format(date) : dateFmt.format(date);
}

// URLs in message text become links that open in the default browser.
const URL_RE = /https?:\/\/[^\s<>"'「」『』（）]+/g;

function appendLinkified(parent: HTMLElement, text: string) {
  let last = 0;
  for (const match of text.matchAll(URL_RE)) {
    const start = match.index ?? 0;
    // Punctuation right after a link usually ends the sentence, not the URL.
    const url = match[0].replace(/[.,!?;:、。，！？)]+$/, "");
    if (start > last) parent.append(text.slice(last, start));
    const link = el("a", "link", url);
    link.href = url;
    link.title = url;
    link.addEventListener("click", (e) => {
      e.preventDefault();
      openUrl(url).catch((err) => toast(`無法開啟連結：${errText(err)}`));
    });
    parent.append(link);
    last = start + url.length;
  }
  if (last < text.length) parent.append(text.slice(last));
}

// ---------- banner & toast ----------

let toastTimer: number | undefined;
function toast(message: string) {
  ui.toast.textContent = message;
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (ui.toast.hidden = true), Math.max(4000, message.length * 120));
}

function showBanner(text: string, action: string, onClick: () => void) {
  ui.bannerText.textContent = text;
  ui.bannerBtn.textContent = action;
  ui.bannerBtn.onclick = onClick;
  ui.banner.hidden = false;
}

// ---------- login ----------

function showLogin(message = "", canRetry = false) {
  // Whatever happens next replaces a retry waiting for the network (showUnreachable sets a new one).
  waitingForNetwork = false;
  clearTimeout(restoreRetry);
  ui.mainView.hidden = true;
  ui.loginView.hidden = false;
  ui.qrBox.replaceChildren();
  ui.qrBox.hidden = true;
  ui.pinBox.hidden = true;
  ui.loginBtn.disabled = false;
  ui.riskBox.hidden = false;
  ui.riskCheck.checked = false;
  ui.retryBtn.hidden = !canRetry;
  ui.loginStatus.textContent = message;
}

async function startQrLogin() {
  // Every new login needs a yes to the risks: this is an unofficial app, and LINE may delete accounts.
  if (!ui.riskCheck.checked) {
    ui.loginStatus.textContent = "請先看完下面的說明並打勾，才能登入。";
    ui.riskCheck.focus();
    return;
  }
  ui.loginBtn.disabled = true;
  ui.retryBtn.hidden = true;
  ui.pinBox.hidden = true;
  ui.loginStatus.textContent = "正在向 LINE 取得 QR code…";
  try {
    await request("login.qr");
  } catch (e) {
    ui.loginStatus.textContent = `無法開始登入：${errText(e)}`;
    ui.loginBtn.disabled = false;
  }
}

async function showQr(url: string) {
  try {
    // Rendered locally: the URL carries a login secret and must not go to any QR web service.
    ui.riskBox.hidden = true;
    ui.qrBox.innerHTML = await QRCode.toString(url, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
    ui.qrBox.hidden = false;
    ui.pinBox.hidden = true;
    ui.loginStatus.textContent = "用手機 LINE 的 QR code 掃描器掃描（幾分鐘內有效）";
  } catch (e) {
    ui.loginStatus.textContent = `無法產生 QR code：${errText(e)}`;
  }
}

function showPin(pincode: string) {
  ui.qrBox.hidden = true;
  ui.pinCode.textContent = pincode;
  ui.pinBox.hidden = false;
  ui.loginStatus.textContent = "已掃描。請在手機上輸入這組驗證碼。";
}

function loginFailedText(message: string, resumable: boolean): string {
  if (resumable) {
    return `登入沒有完成：${message}。LINE 已經發出登入憑證，按「重試恢復上次的登入」` +
      "可以接著完成登入，不用重新掃描。";
  }
  if (/timed out|Timeout/i.test(message)) return "QR code 已過期，請重新產生。";
  return `登入失敗：${message}`;
}

// ---------- chat list ----------

/** Turns LINE's unread count into the one to show. */
function setUnread(chat: ChatSummary) {
  chat.unread = unreadShown(chat.id, chat.unread, chat.lastTime);
  // The list may have been made just before the chat was read on the phone.
  if (isChecked(chat.id, chat.lastMessageId)) chat.unread = 0;
}

/** LINE's news about one chat in the list. */
function onChatNews(chat: ChatSummary) {
  const index = state.chats.findIndex((c) => c.id === chat.id);
  if (index < 0) return scheduleRefresh();
  setUnread(chat);
  if (chat.id === state.activeChatId && document.hasFocus() && !document.hidden) chat.unread = 0;
  state.chats[index] = chat;
  sortChats(state.chats);
  renderChatList();
  if (chat.id === state.activeChatId) renderChatHeader();
}

const friendList = new FriendList(ui.friendList, ui.friendStatus, {
  open: openById,
  profile: (friend) => openProfile(friend),
  activeChatId: () => state.activeChatId,
  retry: () => loadPeople(),
});

function renderFriends() {
  if (state.tab !== "friends") return;
  friendList.show({ friends: state.friends, groups: state.groups, error: state.friendsError }, state.filter);
}

function showTab(tab: "chats" | "friends") {
  state.tab = tab;
  const friends = tab === "friends";
  ui.tabChats.setAttribute("aria-selected", String(!friends));
  ui.tabFriends.setAttribute("aria-selected", String(friends));
  ui.chatList.hidden = ui.listStatus.hidden = ui.chatTools.hidden = friends;
  ui.friendList.hidden = ui.friendStatus.hidden = !friends;
  ui.search.placeholder = friends ? "搜尋好友和群組" : "搜尋聊天和好友";
  if (!friends) return;
  renderFriends();
  loadPeople();
}

/** Opens a chat by the id of a chat, a friend or a group; it may not be in the list yet. */
function openById(id: string) {
  const friend = state.friends?.find((f) => f.mid === id);
  if (friend) return openChatWith(friend);
  const group = state.groups?.find((g) => g.id === id);
  if (group && !state.chats.some((c) => c.id === id)) state.chats.push({ ...group });
  void openChat(id);
}

/** The friend list is asked for again after this long, when it is needed. */
const FRIENDS_FRESH_MS = 10 * 60_000;
let friendsLoadedAt = 0;
let friendsJob: Promise<void> | null = null;

function loadFriends(): Promise<void> {
  if (state.friends && Date.now() - friendsLoadedAt < FRIENDS_FRESH_MS) return Promise.resolve();
  friendsJob ??= (async () => {
    const account = state.profile?.mid;
    state.friendsError = "";
    renderFriends();
    try {
      const friends = await request<Friend[]>("people.friends");
      if (!account || state.profile?.mid !== account) return;
      state.friends = friends;
      friendsLoadedAt = Date.now();
    } catch (e) {
      // With an older list at hand, that one will do.
      if (!state.friends && state.profile?.mid === account) state.friendsError = errText(e);
    }
    renderFriends();
    if (state.filter.trim()) renderChatList();
  })().finally(() => (friendsJob = null));
  return friendsJob;
}

/** What the search and the 好友 tab need besides the chats. */
function loadPeople() {
  void loadFriends();
  void loadGroups();
}

let loadingGroups = false;
/** Gets the names of all groups, once they are needed. */
async function loadGroups() {
  if (state.groups || loadingGroups) return;
  loadingGroups = true;
  const account = state.profile?.mid;
  try {
    const groups = await request<ChatSummary[]>("chats.groups");
    if (state.profile?.mid !== account) return;
    state.groups = groups;
    renderChatList();
    renderFriends();
  } catch (e) {
    console.warn("groups failed", e); // tried again with the next letter
  } finally {
    loadingGroups = false;
  }
}

let refreshing: Promise<void> | null = null;
function refreshChats(): Promise<void> {
  refreshing ??= (async () => {
    if (!state.chats.length) ui.listStatus.textContent = "載入聊天列表…";
    ui.refreshBtn.disabled = true;
    try {
      const chats = await request<ChatSummary[]>("chats.list");
      for (const chat of chats) setUnread(chat);
      // A chat opened from a profile is not in LINE's list until something is written in it.
      const open = activeChat();
      state.chats = open && !chats.some((c) => c.id === open.id) ? [...chats, open] : chats;
      sortChats(state.chats);
      ui.listStatus.textContent = state.chats.length ? "" : "沒有聊天";
      renderChatList();
      renderChatHeader();
    } catch (e) {
      ui.listStatus.textContent = `無法載入聊天列表：${errText(e)}`;
    } finally {
      ui.refreshBtn.disabled = false;
    }
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

let refreshTimer: number | undefined;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => void refreshChats(), 800);
}

/** 全部已讀 is running. */
let markingAll = false;

function renderChatList() {
  const query = state.filter.trim().toLowerCase();
  const frag = document.createDocumentFragment();
  let shown = 0;
  let unreadChats = 0;
  let unreadTotal = 0;
  for (const chat of state.chats) {
    // Hidden and deleted chats stay out of the list (and the unread count), but searching finds them.
    const listed = isChatListed(chat.id, chat.lastTime);
    if (listed && chat.unread > 0) {
      unreadChats++;
      if (!isMuted(chat.id, chat.muted)) unreadTotal += chat.unread;
    }
    if (query ? !chat.name.toLowerCase().includes(query) : !listed) continue;
    shown++;
    const pinned = isPinned(chat.id);
    const item = el("li", "chat-item");
    item.classList.toggle("active", chat.id === state.activeChatId);
    item.classList.toggle("pinned", pinned);
    item.classList.toggle("unlisted", !listed);
    item.dataset.id = chat.id;
    const top = el("div", "chat-top");
    top.append(el("span", "chat-name", chat.name));
    if (isSquare(chat.id)) {
      const flag = el("span", "chat-flag", "社群");
      if (chat.community) flag.title = chat.community;
      top.append(flag);
    }
    if (!listed) top.append(el("span", "chat-flag", "已隱藏"));
    if (isMuted(chat.id, chat.muted)) top.append(icon("muted", "muted-mark", "已關閉通知"));
    if (pinned) top.append(icon("pin", "pin-mark", "已釘選"));
    top.append(el("span", "chat-time", shortTime(chat.lastTime)));
    const bottom = el("div", "chat-bottom");
    // A chat deleted here shows no preview until a new message comes.
    const cleared = clearedUpTo(chat.id);
    bottom.append(el("span", "chat-last", cleared !== undefined && chat.lastTime <= cleared ? "" : chat.lastText));
    if (chat.unread > 0) bottom.append(el("span", "badge", chat.unread > 999 ? "999+" : String(chat.unread)));
    const body = el("div", "chat-body");
    body.append(top, bottom);
    item.append(avatar(chat.name, chat.picture), body);
    frag.append(item);
  }
  if (query) {
    const listed = new Set(state.chats.map((c) => c.id));
    const quiet = (state.groups ?? []).filter((g) => !listed.has(g.id) && g.name.toLowerCase().includes(query));
    const friends = (state.friends ?? []).filter((f) => !listed.has(f.mid) && friendMatches(f, query));
    friends.sort((a, b) => Number(!!a.official) - Number(!!b.official) || a.name.localeCompare(b.name, "zh-TW"));
    if (friends.length) frag.append(el("li", "chat-section", "好友"), ...friends.map((f) => friendRow(f)));
    if (quiet.length) frag.append(el("li", "chat-section", "很久沒有訊息的群組"), ...quiet.map((g) => personRow(g)));
    shown += friends.length + quiet.length;
  }
  ui.chatList.replaceChildren(frag);
  if (state.chats.length) {
    ui.listStatus.textContent = shown ? "" : query ? (state.friends || state.friendsError ? "找不到符合的聊天或好友" : "正在找好友…") : "沒有聊天（隱藏的聊天可以用搜尋找到）";
  }
  if (!markingAll) ui.markAllRead.disabled = unreadChats === 0;
  showUnread(unreadTotal);
}

function onChatContextMenu(e: MouseEvent) {
  const item = (e.target as HTMLElement).closest<HTMLElement>(".chat-item");
  const chatId = item?.dataset.id;
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chatId || !chat) return;
  e.preventDefault();
  const muted = isMuted(chatId, chat.muted);
  const listed = isChatListed(chatId, chat.lastTime);
  const items: MenuItem[] = [
    {
      label: isPinned(chatId) ? "取消釘選" : "釘選聊天",
      action: () => {
        togglePin(chatId);
        sortChats(state.chats);
        renderChatList();
      },
    },
    {
      label: muted ? "開啟通知" : "關閉通知",
      action: () => {
        setMuted(chatId, !muted);
        renderChatList();
        renderChatHeader();
      },
    },
  ];
  if (chat.unread > 0) items.push({ label: "標為已讀", action: () => void markOneRead(chat) });
  items.push(
    listed
      ? { label: "隱藏聊天", action: () => hideFromList(chat) }
      : {
        label: "取消隱藏",
        action: () => {
          unhideChat(chatId);
          renderChatList();
        },
      },
    { label: "刪除聊天…", action: () => void deleteChatHere(chat) },
  );
  showMenu(e.clientX, e.clientY, items);
}

/** Closes the open chat, back to the empty view (the chat was hidden or deleted). */
function closeActiveChat() {
  const chatId = state.activeChatId;
  if (!chatId) return;
  state.drafts.set(chatId, ui.input.value);
  search.close();
  mentionPicker.close();
  state.activeChatId = null;
  sendNotice("chats.watch", { chatId: null });
  friendList.mark();
  state.unreadFrom = null;
  state.unseenBelow = 0;
  renderReplyBar();
  ui.jumpBottom.hidden = true;
  showEmptyConversation();
}

function hideFromList(chat: ChatSummary) {
  hideChat(chat.id, chat.lastTime);
  if (state.activeChatId === chat.id) closeActiveChat();
  renderChatList();
  toast(`已隱藏「${chat.name}」。有新訊息時會再出現，也可以用上面的搜尋找到。`);
}

async function deleteChatHere(chat: ChatSummary) {
  const ok = await confirm(
    `「${chat.name}」的聊天記錄只會從這台電腦刪除，你手機上的 LINE 和聊天裡的其他人都還看得到。` +
      "之後有人再傳訊息，這個聊天會再出現，但只有新的訊息。",
    { title: "刪除聊天", kind: "warning", okLabel: "刪除", cancelLabel: "取消" },
  );
  if (!ok) return;
  const loaded = state.messages.get(chat.id) ?? [];
  const upTo = loaded.reduce((newest, m) => (m.pending ? newest : Math.max(newest, m.createdTime)), chat.lastTime);
  // Its unread messages go with it, here only: LINE is not told they were read.
  markReadHere(chat.id, chat.unread, upTo);
  chat.unread = 0;
  deleteChat(chat.id, upTo);
  if (state.activeChatId === chat.id) closeActiveChat();
  state.messages.delete(chat.id);
  state.hasOlder.delete(chat.id);
  state.drafts.delete(chat.id);
  state.replies.delete(chat.id);
  renderChatList();
  toast(`已從這台電腦刪除「${chat.name}」`);
}

/** The newest message LINE knows of in a chat, to mark the chat read up to. */
function newestMessageId(chat: ChatSummary): string | undefined {
  const loaded = newestId(state.messages.get(chat.id) ?? []);
  return loaded ? newerId(chat.lastMessageId, loaded) : chat.lastMessageId;
}

/**
 * Marks a chat read without opening it. With 傳送已讀 on LINE is told (the others see 已讀);
 * with it off only the count here goes away.
 */
async function markChatRead(chat: ChatSummary): Promise<void> {
  const messageId = state.sendReadReceipts ? newestMessageId(chat) : undefined;
  if (messageId) {
    await request("messages.markRead", { chatId: chat.id, messageId });
    state.lastReadSent.set(chat.id, messageId);
    forgetReadHere(chat.id);
  } else {
    markReadHere(chat.id, chat.unread, chat.lastTime);
  }
  chat.unread = 0;
}

async function markOneRead(chat: ChatSummary) {
  try {
    await markChatRead(chat);
  } catch (e) {
    toast(`無法標為已讀：${errText(e)}`);
  }
  renderChatList();
}

/** 全部已讀: every chat in the list, one at a time (LINE has no call for all at once). */
async function markAllRead() {
  if (markingAll) return;
  const targets = state.chats.filter((c) => c.unread > 0 && isChatListed(c.id, c.lastTime));
  if (!targets.length) return;
  const total = targets.reduce((sum, c) => sum + c.unread, 0);
  const what = `${targets.length} 個聊天、共 ${total} 則未讀訊息會標為已讀`;
  const ok = await confirm(
    state.sendReadReceipts
      ? `${what}，對方會看到「已讀」。`
      : `${what}。\n\n「傳送已讀」是關閉的，所以只會清掉這台電腦上的未讀數字，對方不會看到「已讀」。`,
    { title: "全部已讀", kind: "info", okLabel: "全部已讀", cancelLabel: "取消" },
  );
  if (!ok) return;
  markingAll = true;
  ui.markAllRead.disabled = true;
  let failed = 0;
  let lastError = "";
  try {
    for (const [index, chat] of targets.entries()) {
      if (chat.unread <= 0) continue; // read in the meantime
      if (state.sendReadReceipts) {
        ui.markAllRead.textContent = `${index + 1}/${targets.length}`;
        if (index > 0) await sleep(MARK_ALL_GAP_MS);
      }
      try {
        await markChatRead(chat);
      } catch (e) {
        failed++;
        lastError = errText(e);
      }
      renderChatList();
    }
  } finally {
    markingAll = false;
    ui.markAllRead.textContent = "全部已讀";
    renderChatList();
  }
  if (failed) toast(`有 ${failed} 個聊天沒能標為已讀：${lastError}`);
}

// ---------- conversation ----------

const activeChat = () => state.chats.find((chat) => chat.id === state.activeChatId);
const nearBottom = () => ui.messages.scrollHeight - ui.messages.scrollTop - ui.messages.clientHeight < 80;
const scrollToBottom = () => {
  ui.messages.scrollTop = ui.messages.scrollHeight;
};

function headerButton(name: keyof typeof ICONS, label: string, onClick: () => void): HTMLButtonElement {
  const button = el("button", "icon-btn header-btn");
  button.type = "button";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.innerHTML = ICONS[name]; // fixed markup, never user data
  button.addEventListener("click", onClick);
  return button;
}

/** Friends can be called, and groups have calls to join; official accounts cannot be called from here. */
const canCall = (chat: ChatSummary) =>
  isGroupChat(chat.id) || (chat.type === "USER" && !chat.official && chat.id !== state.profile?.mid);

/** Asks before calling, with a menu under `from`: a wrong click must not ring somebody's phone. */
function offerCall(from: HTMLElement, chat: ChatSummary) {
  const { left, bottom } = from.getBoundingClientRect();
  let label = `打電話給「${chat.name}」`;
  if (isGroupChat(chat.id)) {
    const running = runningCall(chat.id);
    if (running?.video) return toast("這個群組正在視訊通話，這裡還不能加入，請用手機加入。");
    label = running ? `加入「${chat.name}」的語音通話` : `在「${chat.name}」開始群組語音通話`;
  }
  showMenu(left, bottom + 4, [{ label, action: () => void startCall(chat.id) }]);
}

/** Somebody's picture; clicking it opens their profile. */
function avatarButton(person: { mid: string; name: string; picture?: string; groupId?: string }): HTMLElement {
  const button = el("button", "avatar-btn");
  button.type = "button";
  button.title = `${person.name}的個人檔案`;
  button.append(avatar(person.name, person.picture, "small"));
  button.addEventListener("click", () => openProfile(person));
  return button;
}

/** Opens the chat with a friend, who may not be in the list yet. */
function openChatWith({ mid, name, picture, official }: { mid: string; name: string; picture?: string; official?: boolean }) {
  if (!state.chats.some((c) => c.id === mid)) {
    state.chats.push({ id: mid, type: "USER", name, picture, official, unread: 0, lastText: "", lastTime: 0 });
  }
  void openChat(mid);
}

function renderChatHeader() {
  const chat = activeChat();
  if (!chat) {
    ui.chatHeader.replaceChildren();
    return;
  }
  const title = el("span", "chat-title", chat.name);
  if (isSquare(chat.id)) title.append(el("span", "chat-flag", chat.community ? `社群：${chat.community}` : "社群"));
  const actions = el("div", "header-actions");
  if (canCall(chat)) {
    const callBtn = headerButton("phone", isGroupChat(chat.id) ? "群組語音通話" : "語音通話", () => offerCall(callBtn, chat));
    actions.append(callBtn);
  }
  if (hasMembers(chat.id)) {
    const members = state.members.get(chat.id);
    const membersBtn = headerButton("members", "成員", () => void showMembers(chat));
    const count = chat.memberCount ?? members?.length;
    if (count) membersBtn.append(el("span", "header-count", String(count)));
    actions.append(membersBtn);
  }
  if (isGroupChat(chat.id) || canCall(chat)) {
    actions.append(
      headerButton("album", "相簿", () => openAlbums(chat.id, chat.name)),
      headerButton("note", "記事本", () => openNotes(chat.id, chat.name)),
    );
  }
  actions.append(headerButton("search", "搜尋訊息（Ctrl+F）", () => search.open()));
  const picture = chat.type === "USER"
    ? avatarButton({ mid: chat.id, name: chat.name, picture: chat.picture })
    : avatar(chat.name, chat.picture, "small");
  const parts: HTMLElement[] = [picture, title];
  if (isMuted(chat.id, chat.muted)) parts.push(icon("muted", "muted-mark", "已關閉通知"));
  parts.push(actions);
  ui.chatHeader.replaceChildren(...parts);
}

const membersInFlight = new Map<string, Promise<MemberInfo[]>>();

/** A group's members, from LINE the first time and then from memory. */
function loadMembers(chatId: string): Promise<MemberInfo[]> {
  const known = state.members.get(chatId);
  if (known) return Promise.resolve(known);
  let job = membersInFlight.get(chatId);
  if (!job) {
    job = request<{ members: MemberInfo[] }>("chats.members", { chatId })
      .then(({ members }) => {
        state.members.set(chatId, members);
        if (state.activeChatId === chatId) {
          renderChatHeader();
          // Senders LINE gave no name for can now show theirs.
          if (visibleMessages(chatId).some((m) => !m.isMine && !m.fromName)) rerenderKeepingScroll();
          // An "@" typed before the names arrived gets its list now.
          if (document.activeElement === ui.input) mentionPicker.update();
        }
        return members;
      })
      .finally(() => membersInFlight.delete(chatId));
    membersInFlight.set(chatId, job);
  }
  return job;
}

async function showMembers(chat: ChatSummary) {
  let members: MemberInfo[];
  try {
    members = await loadMembers(chat.id);
  } catch (e) {
    toast(`無法載入成員：${errText(e)}`);
    return;
  }
  const me = state.profile?.mid;
  const sorted = [...members].sort((a, b) =>
    Number(b.mid === me) - Number(a.mid === me) || a.name.localeCompare(b.name, "zh-TW")
  );
  const picked = await pickFromList(sorted, {
    title: `成員（${Math.max(members.length, chat.memberCount ?? 0)}）`,
    footer: isSquare(chat.id) && (chat.memberCount ?? 0) > members.length + 20 ? `這裡只列出 ${members.length} 位` : undefined,
    hint: "點一下成員，看個人檔案或在訊息裡 @提及",
    placeholder: "搜尋成員",
    empty: members.length ? "找不到符合的成員" : "讀不到成員名單",
    name: (m) => m.name,
    picture: (m) => m.picture,
    detail: (m) => (m.mid === me ? "你" : undefined),
    avatar: (name, picture) => avatar(name, picture, "small"),
    closeLabel: "關閉",
  });
  if (picked) openProfile({ ...picked, groupId: chat.id });
}

/** Who has read one of this account's messages in a group, as far as LINE has said. */
async function showReaders(message: MessageItem) {
  if (!isSentId(message.id)) return;
  const id = BigInt(message.id);
  const mids = [...(state.readers.get(message.chatId) ?? new Map<string, bigint>())]
    .filter(([, upTo]) => upTo >= id)
    .map(([mid]) => mid);
  const members = await loadMembers(message.chatId).catch(() => [] as MemberInfo[]);
  const byMid = new Map(members.map((m) => [m.mid, m]));
  const readers = mids
    .map((mid): MemberInfo => byMid.get(mid) ?? { mid, name: memberName(message.chatId, mid) })
    .sort((a, b) => a.name.localeCompare(b.name, "zh-TW"));
  const total = Math.max(readers.length, message.readCount ?? 0);
  const unnamed = total - readers.length;
  await pickFromList(readers, {
    title: `已讀（${total}）`,
    placeholder: "搜尋成員",
    empty: total ? "LINE 沒有提供已讀的名單" : "還沒有人讀",
    name: (m) => m.name,
    picture: (m) => m.picture,
    pickable: () => false,
    avatar: (name, picture) => avatar(name, picture, "small"),
    footer: unnamed > 0 && readers.length ? `另外還有 ${unnamed} 人已讀，LINE 沒有提供名字` : undefined,
    closeLabel: "關閉",
  });
}

function showEmptyConversation() {
  ui.chatHeader.replaceChildren();
  ui.composer.hidden = true;
  picker.close();
  ui.messages.replaceChildren(el("div", "placeholder", "選一個聊天開始"));
}

async function openChat(chatId: string) {
  if (state.activeChatId === chatId) return;
  if (state.activeChatId) state.drafts.set(state.activeChatId, ui.input.value);
  // How many were unread before opening, to mark where they start.
  const unread = state.chats.find((c) => c.id === chatId)?.unread ?? 0;
  search.close();
  mentionPicker.close();
  // Opened from a search: a hidden chat is back in the list.
  unhideChat(chatId);
  state.activeChatId = chatId;
  state.unseenBelow = 0;
  state.unreadFrom = null;
  renderChatList();
  friendList.mark();
  renderChatHeader();
  ui.composer.hidden = false;
  ui.input.value = state.drafts.get(chatId) ?? "";
  autoGrow();
  renderReplyBar();
  if (hasMembers(chatId)) {
    loadMembers(chatId).catch((e) => console.warn("members failed", e));
  }
  watchGroupCall(isGroupChat(chatId) ? chatId : null);
  sendNotice("chats.watch", { chatId });

  if (!state.messages.has(chatId)) {
    ui.messages.replaceChildren(el("div", "placeholder", "載入訊息…"));
    try {
      const list = await request<MessageItem[]>("messages.list", { chatId, count: PAGE_SIZE });
      state.messages.set(chatId, list);
      state.hasOlder.set(chatId, mayHaveOlder(chatId, list, list.length >= PAGE_SIZE));
    } catch (e) {
      if (state.activeChatId === chatId) {
        ui.messages.replaceChildren(el("div", "placeholder", `無法載入訊息：${errText(e)}`));
      }
      return;
    }
  }
  if (state.activeChatId !== chatId) return;
  state.unreadFrom = firstUnreadId(chatId, unread);
  renderMessages();
  scrollToBottom();
  // With more unread than fits on screen, start at the first unread message instead.
  const divider = ui.messages.querySelector<HTMLElement>(".unread-divider");
  if (divider) {
    const top = divider.getBoundingClientRect().top - ui.messages.getBoundingClientRect().top + ui.messages.scrollTop;
    if (top < ui.messages.scrollTop) ui.messages.scrollTop = Math.max(0, top - 12);
  }
  markActiveChatRead();
  ui.input.focus();
  void loadReadState(chatId);
}

/** The first of the last `unread` messages from others, if they are all loaded. */
function firstUnreadId(chatId: string, unread: number): string | null {
  if (unread <= 0) return null;
  const theirs = visibleMessages(chatId).filter((m) => !m.isMine);
  return unread <= theirs.length ? theirs[theirs.length - unread].id : null;
}

// Pictures load when they scroll near the view, not all at once.
const waitingThumbs = new WeakMap<Element, MessageItem>();
const thumbObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      thumbObserver.unobserve(entry.target);
      const message = waitingThumbs.get(entry.target);
      if (!message) continue;
      const box = entry.target as HTMLElement;
      if (message.media?.kind === "video") void fillVideoThumb(box, message);
      else void fillThumb(box, message);
    }
  },
  { root: ui.messages, rootMargin: "600px 0px" },
);

function renderMessages() {
  const chatId = state.activeChatId;
  if (!chatId) return;
  const list = visibleMessages(chatId);
  const isGroup = !chatId.startsWith("u");
  const frag = document.createDocumentFragment();
  thumbObserver.disconnect();

  if (state.hasOlder.get(chatId)) {
    const more = el("button", "load-older", state.loadingOlder ? "載入中…" : "載入更早的訊息");
    more.type = "button";
    more.disabled = state.loadingOlder;
    more.addEventListener("click", () => void loadOlder());
    frag.append(more);
  }
  let lastDay = "";
  let previous: MessageItem | null = null;
  for (const message of list) {
    const day = message.createdTime ? dayFmt.format(new Date(message.createdTime)) : "";
    if (day && day !== lastDay) {
      frag.append(el("div", "day", day));
      lastDay = day;
      previous = null;
    }
    if (message.id === state.unreadFrom) {
      const divider = el("div", "unread-divider");
      divider.append(el("span", "", "以下為尚未閱讀的訊息"));
      frag.append(divider);
      previous = null;
    }
    const head = !previous || previous.from !== message.from ||
      message.createdTime - previous.createdTime > GROUP_GAP_MS;
    frag.append(messageRow(message, isGroup, head));
    previous = message;
  }
  if (!list.length) frag.append(el("div", "placeholder", "這裡沒有訊息。很久以前的聊天記錄只留在手機上，LINE 不會提供給電腦；直接傳新訊息就能繼續聊。"));
  ui.messages.replaceChildren(frag);
  search.highlight(ui.messages);
  updateJumpButton();
}

/** Redraws the open chat without moving what is on screen (or staying at the bottom). */
function rerenderKeepingScroll() {
  const atBottom = nearBottom();
  const fromBottom = ui.messages.scrollHeight - ui.messages.scrollTop;
  renderMessages();
  if (atBottom) scrollToBottom();
  else ui.messages.scrollTop = ui.messages.scrollHeight - fromBottom;
}

/** Scrolls a message into the middle of the view and flashes it. */
function scrollToMessage(messageId: string): boolean {
  const row = ui.messages.querySelector<HTMLElement>(`.msg[data-id="${CSS.escape(messageId)}"]`);
  if (!row) return false;
  row.scrollIntoView({ block: "center" });
  row.classList.remove("flash");
  void row.offsetWidth; // restart the animation
  row.classList.add("flash");
  return true;
}

function updateJumpButton() {
  const away = !nearBottom();
  if (!away) state.unseenBelow = 0;
  ui.jumpBottom.hidden = !away || !state.activeChatId;
  if (ui.jumpBottom.hidden) return;
  ui.jumpCount.textContent = state.unseenBelow ? `${state.unseenBelow > 99 ? "99+" : state.unseenBelow} 則新訊息 ` : "";
  // Just above whatever sits under the message list (composer, reply bar, sticker panel).
  const pane = ui.messages.parentElement?.getBoundingClientRect();
  const list = ui.messages.getBoundingClientRect();
  if (pane) ui.jumpBottom.style.bottom = `${Math.max(16, pane.bottom - list.bottom + 16)}px`;
}

function messageRow(message: MessageItem, isGroup: boolean, head: boolean): HTMLElement {
  const row = el("div", message.isMine ? "msg mine" : "msg theirs");
  row.dataset.id = message.id;
  if (head) row.classList.add("head");
  const from = message.isMine ? null : senderOf(message);
  if (from) {
    const person = { mid: message.from, ...from, groupId: isGroup ? message.chatId : undefined };
    row.append(head ? avatarButton(person) : el("div", "avatar-spacer"));
  }
  const content = el("div", "msg-content");
  if (isGroup && from && head) content.append(el("div", "msg-sender", from.name));
  if (message.replyTo && !message.unsent) content.append(replyQuote(message));

  const meta = el("div", "msg-meta");
  if (message.pending) {
    meta.textContent = "傳送中";
  } else if (message.failed) {
    meta.textContent = message.contentType === "NONE" ? "傳送失敗，點此重新編輯" : "傳送失敗，點此移除";
    meta.title = message.failed;
    meta.classList.add("failed");
    meta.addEventListener("click", () => onFailedClick(message));
  } else {
    const time = message.createdTime ? timeFmt.format(new Date(message.createdTime)) : "";
    // The read label stays in the row (empty until someone reads it) so it can be updated in place.
    const read = el("span", "msg-read", readLabel(message));
    if (isGroup && message.isMine) {
      read.classList.add("clickable");
      read.title = "看看誰已讀";
      read.addEventListener("click", () => void showReaders(message));
    }
    meta.append(read, el("span", "msg-time", message.edited ? `已編輯 ${time}` : time));
  }

  const line = el("div", "msg-line");
  line.append(messageBody(message), meta);
  content.append(line);
  const reactions = reactionsPill(message);
  if (reactions) content.append(reactions);
  row.append(content);
  return row;
}

/** A short description of a message, for reply quotes. */
function snippetOf(message: MessageItem): string {
  if (message.unsent) return "已收回的訊息";
  if (message.contentType === "NONE" && message.text) return message.text.replace(/\s+/g, " ").slice(0, 80);
  return message.preview || "[訊息]";
}

/** The quoted message above a reply; clicking it jumps to the original. */
function replyQuote(message: MessageItem): HTMLElement {
  const original = message.replyTo ? findMessage(message.chatId, message.replyTo) : undefined;
  const quote = el("button", "reply-quote");
  quote.type = "button";
  if (original) {
    const who = original.isMine ? "你" : original.fromName ?? memberName(message.chatId, original.from);
    quote.append(el("span", "reply-quote-name", who), el("span", "reply-quote-text", snippetOf(original)));
    quote.title = "跳到原本的訊息";
  } else {
    quote.append(el("span", "reply-quote-text", "回覆一則較早的訊息"));
    quote.title = "原本的訊息還沒載入，往上捲動載入更早的訊息後就能跳過去";
  }
  quote.addEventListener("click", () => {
    if (!message.replyTo || !scrollToMessage(message.replyTo)) {
      toast("原本的訊息還沒載入，往上捲動可以載入更早的訊息");
    }
  });
  return quote;
}

function mentionSpan(mention: Mention, text: string): HTMLElement {
  const span = el("span", "mention", text);
  if (mention.all || mention.mid === state.profile?.mid) span.classList.add("mention-self");
  return span;
}

/** A LINE emoji; its text form stands in if the picture cannot load. */
function emojiImage(emoji: EmojiItem, text: string): HTMLElement {
  const img = el("img", "sticon");
  img.alt = text;
  img.title = text;
  img.loading = "lazy";
  img.draggable = false;
  img.referrerPolicy = "no-referrer";
  img.src = emoji.url;
  img.addEventListener("error", () => img.replaceWith(text));
  return img;
}

/** Message text with @mentions marked, LINE emoji drawn and links made clickable. */
function appendMessageText(parent: HTMLElement, message: Pick<MessageItem, "text" | "mentions" | "emojis">) {
  const text = message.text;
  const pieces = [
    ...(message.mentions ?? []).map((m) => ({ start: m.start, end: m.end, draw: (t: string) => mentionSpan(m, t) })),
    ...(message.emojis ?? []).map((e) => ({ start: e.start, end: e.end, draw: (t: string) => emojiImage(e, t) })),
  ].sort((a, b) => a.start - b.start);
  let last = 0;
  for (const piece of pieces) {
    if (piece.start < last || piece.end > text.length) continue;
    if (piece.start > last) appendLinkified(parent, text.slice(last, piece.start));
    parent.append(piece.draw(text.slice(piece.start, piece.end)));
    last = piece.end;
  }
  if (last < text.length) appendLinkified(parent, text.slice(last));
}

/** One to three LINE emoji and nothing else, which LINE shows large without a bubble. */
function isEmojiOnly(message: MessageItem): boolean {
  const emojis = message.emojis ?? [];
  if (!emojis.length || emojis.length > 3) return false;
  let rest = "";
  let last = 0;
  for (const emoji of emojis) {
    rest += message.text.slice(last, emoji.start);
    last = emoji.end;
  }
  rest += message.text.slice(last);
  return !rest.trim();
}

const mentionsMe = (message: MessageItem) =>
  !!message.mentions?.some((m) => m.all || m.mid === state.profile?.mid);

function locationCard(message: MessageItem): HTMLElement {
  const loc = message.location;
  const card = el("button", "bubble location-card");
  card.type = "button";
  const info = el("div", "card-info");
  info.append(el("div", "card-title", loc?.title || "位置資訊"));
  if (loc?.address) info.append(el("div", "card-detail", loc.address));
  card.append(icon("location", "card-icon"), info);
  if (loc) {
    card.title = "在地圖上開啟";
    card.addEventListener("click", () => {
      const url = `https://www.google.com/maps/search/?api=1&query=${loc.latitude},${loc.longitude}`;
      openUrl(url).catch((err) => toast(`無法開啟地圖：${errText(err)}`));
    });
  }
  return card;
}

function contactCard(message: MessageItem): HTMLElement {
  const { mid, name = "聯絡資訊" } = message.contact ?? {};
  const card = el(mid ? "button" : "div", "bubble contact-card");
  if (card instanceof HTMLButtonElement && mid) {
    card.type = "button";
    card.title = "看個人檔案";
    card.addEventListener("click", () => openProfile({ mid, name }));
  }
  const info = el("div", "card-info");
  info.append(el("div", "card-title", message.contact?.name || "聯絡資訊"), el("div", "card-detail", "LINE 聯絡資訊"));
  card.append(icon("contact", "card-icon"), info);
  return card;
}

const cardHost: CardHost = {
  toast: (text) => toast(text),
  suggest(text) {
    // LINE on a phone sends it at once; here the user gets to see what will be sent.
    if (ui.input.value.trim()) return toast("輸入框裡還有文字，請先送出或清掉。");
    ui.input.value = text;
    ui.input.dispatchEvent(new Event("input", { bubbles: true }));
    ui.input.focus();
    toast("回覆已放進輸入框，按 Enter 送出。");
  },
};

/** A call in the chat's history; clicking it calls back, or offers to join a group's call. */
function callCard(message: MessageItem, { title, detail }: CallInfo): HTMLElement {
  const chat = state.chats.find((c) => c.id === message.chatId);
  const card = el("button", "bubble call-card-bubble");
  card.type = "button";
  const info = el("div", "card-info");
  info.append(el("div", "card-title", title));
  if (detail) info.append(el("div", "card-detail", detail));
  card.append(icon("phone", "card-icon"), info);
  if (chat && canCall(chat)) {
    card.title = isGroupChat(chat.id) ? "群組語音通話" : "打電話";
    card.addEventListener("click", () => offerCall(card, chat));
  } else {
    card.disabled = true;
  }
  return card;
}

/** 「已讀」 in a one-to-one chat, 「已讀 N」 in a group, for this account's messages. */
function readLabel(message: MessageItem): string {
  if (!message.isMine || message.pending || message.failed || message.unsent || !isSentId(message.id)) {
    return "";
  }
  const id = BigInt(message.id);
  let count = 0;
  for (const upTo of state.readers.get(message.chatId)?.values() ?? []) {
    if (upTo >= id) count++;
  }
  count = Math.max(count, message.readCount ?? 0);
  if (!count) return "";
  return message.chatId.startsWith("u") ? "已讀" : `已讀 ${count}`;
}

function updateReadLabels() {
  const chatId = state.activeChatId;
  if (!chatId) return;
  const byId = new Map((state.messages.get(chatId) ?? []).map((m) => [m.id, m]));
  for (const row of ui.messages.querySelectorAll<HTMLElement>(".msg.mine[data-id]")) {
    const message = byId.get(row.dataset.id ?? "");
    const label = row.querySelector(".msg-read");
    if (message && label) label.textContent = readLabel(message);
  }
}

function rememberRead(chatId: string, member: string, messageId: string): boolean {
  if (!isSentId(messageId) || member === state.profile?.mid) return false;
  const readers = state.readers.get(chatId) ?? new Map<string, bigint>();
  state.readers.set(chatId, readers);
  const upTo = BigInt(messageId);
  if (upTo <= (readers.get(member) ?? -1n)) return false;
  readers.set(member, upTo);
  return true;
}

async function loadReadState(chatId: string) {
  try {
    const { readers } = await request<{ readers: Record<string, string> }>("messages.readState", { chatId });
    for (const [member, upTo] of Object.entries(readers)) rememberRead(chatId, member, upTo);
    if (state.activeChatId === chatId) updateReadLabels();
  } catch (e) {
    console.warn("readState failed", e);
  }
}

/** The name and picture to show for a message's sender. */
function senderOf(message: MessageItem): { name: string; picture?: string } {
  if (message.fromName) return { name: message.fromName, picture: message.fromPicture };
  const member = state.members.get(message.chatId)?.find((m) => m.mid === message.from);
  return { name: member?.name ?? "成員", picture: member?.picture ?? message.fromPicture };
}

/** A name for someone in a chat, from its member list or the messages loaded so far. */
function memberName(chatId: string, mid: string): string {
  if (mid === state.profile?.mid) return "你";
  const member = state.members.get(chatId)?.find((m) => m.mid === mid);
  if (member) return member.name;
  const known = state.messages.get(chatId)?.find((m) => m.from === mid && m.fromName)?.fromName;
  if (known) return known;
  if (chatId === mid) return state.chats.find((c) => c.id === chatId)?.name ?? "對方";
  return "成員";
}

function reactionsPill(message: MessageItem): HTMLElement | null {
  const list = message.reactions ?? [];
  if (!list.length || message.unsent) return null;
  const byType = new Map<ReactionKind, string[]>();
  for (const reaction of list) {
    byType.set(reaction.type, [...(byType.get(reaction.type) ?? []), reaction.from]);
  }
  const order = [...byType.entries()].sort((a, b) => b[1].length - a[1].length);
  const pill = el("button", "reactions");
  pill.type = "button";
  pill.textContent = order.slice(0, 3).map(([type]) => REACTION_EMOJI[type]).join("") +
    (list.length > 1 ? ` ${list.length}` : "");
  pill.title = order
    .map(([type, from]) => {
      const names = from.filter(Boolean).map((mid) => memberName(message.chatId, mid));
      const others = from.length - names.length;
      if (others) names.push(names.length ? `另外 ${others} 人` : `${others} 人`);
      return `${REACTION_EMOJI[type]} ${names.join("、")}`;
    })
    .join("\n");
  pill.classList.toggle("mine", list.some((r) => r.from === state.profile?.mid));
  pill.addEventListener("click", (e) => openMessageMenu(e, message));
  return pill;
}

function messageBody(message: MessageItem): HTMLElement {
  if (message.unsent) {
    return el("div", "bubble placeholder-bubble", message.isMine ? "你已收回訊息" : "已收回訊息");
  }
  if (message.contentType === "STICKER" && message.sticker) {
    const { sticker } = message;
    const box = el("div", sticker.kind ? "sticker worded" : "sticker");
    if (sticker.text) box.title = sticker.text;
    box.append(stickerView(sticker, sticker.animated, () => {
      box.className = "bubble placeholder-bubble";
      box.textContent = message.preview || "[貼圖]";
    }));
    return box;
  }
  if (message.contentType === "NONE" && !message.decryptFailed) {
    const bubble = el("div", "bubble");
    appendMessageText(bubble, message);
    if (isEmojiOnly(message)) bubble.classList.add("emoji-only");
    if (mentionsMe(message) && !message.isMine) bubble.classList.add("mentions-me");
    return bubble;
  }
  if (message.contentType === "LOCATION" && !message.decryptFailed) return locationCard(message);
  if (message.contentType === "CONTACT" && !message.decryptFailed) return contactCard(message);
  if (message.call) return callCard(message, message.call);
  const card = message.flex
    ? flexCard(message.flex, cardHost)
    : message.rich
    ? imageMap(message.rich, message.preview, cardHost)
    : null;
  if (card) return card;
  switch (message.media?.kind) {
    case "image":
      return imageBubble(message);
    case "video":
      return videoBubble(message);
    case "audio":
      return audioBubble(message);
    case "file":
      return fileBubble(message);
  }
  return el("div", "bubble placeholder-bubble", message.preview);
}

function showThumb(box: HTMLElement, url: string) {
  const img = el("img");
  img.alt = "圖片";
  img.draggable = false;
  img.src = url;
  box.classList.remove("loading", "error");
  box.replaceChildren(img);
}

async function fillThumb(box: HTMLElement, message: MessageItem) {
  box.classList.add("loading");
  box.classList.remove("error");
  box.replaceChildren(el("span", "media-status", "載入中…"));
  try {
    await loadMedia(message.id, true);
    const url = knownUrl(message.id, true);
    if (url && box.isConnected) showThumb(box, url);
  } catch (e) {
    if (!box.isConnected) return;
    box.classList.remove("loading");
    box.classList.add("error");
    box.title = errText(e);
    // 410: LINE has deleted the file, as it does with old ones; trying again will not help.
    const gone = /HTTP 410/.test(errText(e));
    box.replaceChildren(el("span", "media-status", gone ? "圖片已過期或被刪除" : "無法載入，點一下重試"));
  }
}

function imageBubble(message: MessageItem): HTMLElement {
  const box = el("button", "media-thumb");
  box.type = "button";
  if (message.pending || message.failed) {
    if (message.localUrl) showThumb(box, message.localUrl);
    else if (message.failed) box.append(el("span", "media-status", "沒有送出"));
    if (message.pending) box.append(uploadProgress(message.id));
    return box;
  }
  const url = knownUrl(message.id, true);
  if (url) {
    showThumb(box, url);
  } else {
    box.classList.add("loading");
    box.append(el("span", "media-status", "載入中…"));
    waitingThumbs.set(box, message);
    thumbObserver.observe(box);
  }
  box.title = "點一下放大";
  box.addEventListener("click", () => {
    if (box.classList.contains("error")) void fillThumb(box, message);
    else openViewer(message, toast);
  });
  return box;
}

function showVideoThumb(box: HTMLElement, url: string) {
  let still: HTMLElement;
  if (/\.(jpe?g|png|gif|webp)$/i.test(url)) {
    const img = el("img", "video-still");
    img.alt = "影片預覽";
    img.draggable = false;
    img.src = url;
    still = img;
  } else {
    // No picture came with the video: show a frame from its beginning.
    const video = el("video", "video-still");
    video.muted = true;
    video.preload = "metadata";
    video.src = `${url}#t=0.1`;
    still = video;
  }
  still.addEventListener("error", () => still.remove());
  box.querySelector(".video-still")?.remove();
  box.prepend(still);
}

async function fillVideoThumb(box: HTMLElement, message: MessageItem) {
  let url: string | undefined;
  try {
    await loadMedia(message.id, true);
    url = knownUrl(message.id, true);
  } catch (e) {
    // Videos sent from some computers have no picture. 410: LINE has deleted the file.
    if (/HTTP 404|沒有預覽圖$/.test(errText(e))) url = streamUrl(message.id);
  }
  if (url && box.isConnected) showVideoThumb(box, url);
}

function videoBubble(message: MessageItem): HTMLElement {
  const box = el("button", "media-video");
  box.type = "button";
  const duration = message.media?.durationMs ? formatDuration(message.media.durationMs) : "影片";
  box.append(icon("play", "play-icon"));
  if (message.pending) box.append(uploadProgress(message.id));
  else box.append(el("span", "media-caption", message.failed ? "沒有送出" : duration));
  if (!message.pending && !message.failed) {
    box.title = "點一下播放";
    const url = knownUrl(message.id, true);
    if (url) {
      showVideoThumb(box, url);
    } else {
      waitingThumbs.set(box, message);
      thumbObserver.observe(box);
    }
    box.addEventListener("click", () => openViewer(message, toast));
  }
  return box;
}

function audioBubble(message: MessageItem): HTMLElement {
  const bubble = el("div", "bubble audio-bubble");
  const button = el("button", "audio-play");
  button.type = "button";
  const duration = message.media?.durationMs ? ` ${formatDuration(message.media.durationMs)}` : "";
  button.append(icon("play", "play-icon"), el("span", "", `語音訊息${duration}`));
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await loadMedia(message.id, false);
      const audio = el("audio");
      audio.controls = true;
      audio.autoplay = true;
      audio.src = knownUrl(message.id, false) ?? "";
      bubble.replaceChildren(audio);
    } catch (e) {
      button.disabled = false;
      toast(`無法播放：${errText(e)}`);
    }
  });
  bubble.append(button);
  return bubble;
}

function fileBubble(message: MessageItem): HTMLElement {
  const card = el("button", "bubble file-card");
  card.type = "button";
  const info = el("div", "file-info");
  const detail = message.failed
    ? "沒有送出"
    : message.media?.size
    ? formatSize(message.media.size)
    : "點一下下載";
  info.append(
    el("div", "file-name", message.media?.name ?? "檔案"),
    message.pending ? uploadProgress(message.id) : el("div", "file-size", detail),
  );
  card.append(icon("file", "file-icon"), info);
  if (!message.pending && !message.failed) {
    card.title = "點一下另存新檔";
    card.addEventListener("click", () => void saveMessageFile(message, toast));
  }
  return card;
}

const olderInFlight = new Map<string, Promise<number>>();

/** Loads one page of older messages into a chat; resolves to how many it added. */
function fetchOlder(chatId: string): Promise<number> {
  let job = olderInFlight.get(chatId);
  if (!job) {
    job = (async () => {
      const oldest = state.messages.get(chatId)?.find((m) => !m.pending && !m.failed && isSentId(m.id));
      if (!oldest || !state.hasOlder.get(chatId)) return 0;
      const older = await request<MessageItem[]>("messages.list", {
        chatId,
        count: PAGE_SIZE,
        before: { id: oldest.id, deliveredTime: oldest.deliveredTime },
      });
      const current = state.messages.get(chatId) ?? [];
      const known = new Set(current.map((m) => m.id));
      const fresh = older.filter((m) => !known.has(m.id));
      state.messages.set(chatId, [...fresh, ...current]);
      state.hasOlder.set(chatId, mayHaveOlder(chatId, older, fresh.length > 0 && older.length >= PAGE_SIZE - 1));
      return fresh.length;
    })().finally(() => olderInFlight.delete(chatId));
    olderInFlight.set(chatId, job);
  }
  return job;
}

async function loadOlder() {
  const chatId = state.activeChatId;
  if (!chatId || state.loadingOlder || !state.hasOlder.get(chatId)) return;
  state.loadingOlder = true;
  rerenderKeepingScroll();
  try {
    await fetchOlder(chatId);
    search.refresh();
  } catch (e) {
    toast(`無法載入更早的訊息：${errText(e)}`);
  } finally {
    state.loadingOlder = false;
    if (state.activeChatId === chatId) rerenderKeepingScroll();
  }
}

/** Whether a message from the event stream is the copy of one we are still sending. */
function isEchoOf(local: MessageItem, incoming: MessageItem): boolean {
  if (local.contentType !== incoming.contentType) return false;
  // "sent-": LINE took this file, but did not say which message it had become (see
  // sidecar/src/send.ts).
  if (!local.pending && !local.id.startsWith("sent-")) return false;
  if (incoming.contentType === "NONE") return local.text === incoming.text;
  if (incoming.contentType === "STICKER") return local.sticker?.stickerId === incoming.sticker?.stickerId;
  // Pictures and videos come back without a name. They are sent one at a time, so it is the first.
  return !!local.media && (!incoming.media?.name || incoming.media.name === local.media.name);
}

/** Adds or updates a message in a loaded conversation. */
function upsertMessage(message: MessageItem): "added" | "updated" | "not-loaded" {
  const list = state.messages.get(message.chatId);
  if (!list) return "not-loaded";
  const existing = list.findIndex((m) => m.id === message.id);
  if (existing >= 0) {
    const old = list[existing];
    // An edited message arrives without its reactions; keep the ones already known.
    list[existing] = {
      ...old,
      ...message,
      reactions: message.reactions ?? old.reactions,
      readCount: message.readCount ?? old.readCount,
      pending: false,
      failed: undefined,
    };
    return "updated";
  }
  if (message.isMine) {
    // Our own message came back through the event stream before the send call returned.
    const pending = list.findIndex((m) => isEchoOf(m, message));
    if (pending >= 0) {
      const local = list[pending];
      if (local.localUrl) URL.revokeObjectURL(local.localUrl);
      list[pending] = message;
      return "updated";
    }
  }
  list.push(message);
  list.sort((a, b) => a.createdTime - b.createdTime);
  return "added";
}

function touchChat(message: MessageItem, countUnread: boolean) {
  const chat = state.chats.find((c) => c.id === message.chatId);
  if (!chat) {
    scheduleRefresh(); // a conversation we have not listed yet
    return;
  }
  if (message.createdTime >= chat.lastTime) {
    chat.lastText = message.preview;
    chat.lastTime = message.createdTime;
    if (isSentId(message.id)) chat.lastMessageId = newerId(chat.lastMessageId, message.id);
  }
  // Word that the phone has read it can come before the message itself.
  if (countUnread && !message.call?.answered && !isChecked(chat.id, message.id)) chat.unread += 1;
  if (message.isMine) {
    // Writing in a chat, here or on the phone, means having read it; with 傳送已讀 off, only this
    // computer knows that.
    if (!state.sendReadReceipts) markReadHere(chat.id, chat.unread, message.createdTime);
    chat.unread = 0;
  }
  sortChats(state.chats);
  renderChatList();
}

function onIncomingMessage(message: MessageItem) {
  const isActive = state.activeChatId === message.chatId;
  const focused = document.hasFocus() && !document.hidden;
  const viewing = isActive && focused;
  const wasAtBottom = nearBottom();
  const result = upsertMessage(message);
  // A group's call has started or ended.
  if (message.call && isActive) refreshGroupCall();
  if (!message.edited) touchChat(message, !message.isMine && !viewing && result !== "updated");
  if (isActive && result !== "not-loaded") {
    if (result === "added" && !message.isMine && !wasAtBottom) state.unseenBelow++;
    search.refresh();
    renderMessages();
    if (wasAtBottom || message.isMine) scrollToBottom();
    if (viewing && !message.isMine) markActiveChatRead();
  }
  if (result !== "updated" && !message.isMine && !message.edited && !message.quiet && !focused) notifyMessage(message);
}

/** A Windows notification (and a flashing taskbar button) for a message that came in unseen. */
function notifyMessage(message: MessageItem) {
  const chat = state.chats.find((c) => c.id === message.chatId);
  if (isMuted(message.chatId, chat?.muted) && !mentionsMe(message)) return;
  flashTaskbar();
  const chatName = chat?.name ?? message.fromName ?? "LINE";
  const fromGroup = !message.chatId.startsWith("u") && message.fromName;
  void notify(fromGroup ? `${message.fromName}（${chatName}）` : chatName, message.preview);
}

function markActiveChatRead() {
  const chatId = state.activeChatId;
  if (!chatId) return;
  const chat = activeChat();
  const unread = chat?.unread ?? 0;
  if (chat?.unread) {
    chat.unread = 0;
    renderChatList();
  }
  if (!state.sendReadReceipts) {
    // LINE keeps counting these as unread; remember they were read here so a refresh agrees.
    const newest = state.messages.get(chatId)?.findLast((m) => !m.pending)?.createdTime ?? 0;
    markReadHere(chatId, unread, Math.max(newest, chat?.lastTime ?? 0));
    return;
  }
  // The highest id: messages sent together can have ids that run against their order, and LINE goes
  // on counting those above the one it is told.
  const last = newestId(state.messages.get(chatId)?.filter((m) => !m.isMine) ?? []);
  if (!last || state.lastReadSent.get(chatId) === last) return;
  state.lastReadSent.set(chatId, last);
  request("messages.markRead", { chatId, messageId: last })
    .then(() => forgetReadHere(chatId))
    .catch((e) => {
      state.lastReadSent.delete(chatId);
      console.warn("markRead failed", e);
    });
}

// ---------- reads, reactions, unsent messages ----------

/** A loaded message, looked up in `chatId` first and then everywhere (LINE does not always say). */
function findMessage(chatId: string, messageId: string): MessageItem | undefined {
  const first = state.messages.get(chatId)?.find((m) => m.id === messageId);
  if (first) return first;
  for (const list of state.messages.values()) {
    const found = list.find((m) => m.id === messageId);
    if (found) return found;
  }
  return undefined;
}

/** Redraws one message where it is, keeping the view at the bottom if it was there. */
function rerenderRow(message: MessageItem) {
  if (state.activeChatId !== message.chatId || !isSentId(message.id)) return;
  const old = ui.messages.querySelector<HTMLElement>(`.msg[data-id="${message.id}"]`);
  if (!old) return;
  const wasAtBottom = nearBottom();
  old.replaceWith(messageRow(message, !message.chatId.startsWith("u"), old.classList.contains("head")));
  if (wasAtBottom) scrollToBottom();
}

function setReaction(message: MessageItem, from: string, type: ReactionKind | null) {
  const others = (message.reactions ?? []).filter((r) => r.from !== from);
  message.reactions = type ? [...others, { from, type }] : others;
}

function onRead(chatId: string, reader: string, messageId: string) {
  if (rememberRead(chatId, reader, messageId) && state.activeChatId === chatId) updateReadLabels();
}

const newerId = (a: string | undefined, b: string): string => (a && isSentId(a) && BigInt(a) > BigInt(b) ? a : b);

/** The highest message id in a list, leaving out messages LINE does not have. */
function newestId(messages: MessageItem[]): string | undefined {
  let newest: string | undefined;
  for (const m of messages) if (!m.pending && !m.failed && isSentId(m.id)) newest = newerId(newest, m.id);
  return newest;
}

/** Whether this account has read `chatId` up to a message, on any of its devices. */
function isChecked(chatId: string, messageId: string | undefined): boolean {
  if (!messageId || !isSentId(messageId)) return false;
  return BigInt(messageId) <= (state.checkedUpTo.get(chatId) ?? -1n);
}

/** This account read a chat, on the phone for example: the chat list stops showing it as unread. */
function onChecked(chatId: string, messageId: string) {
  if (!isSentId(messageId) || isChecked(chatId, messageId)) return;
  state.checkedUpTo.set(chatId, BigInt(messageId));
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chat) return;
  if (!isChecked(chatId, chat.lastMessageId)) {
    // Read only in part, as far as can be told here: LINE knows how many are left.
    if (chat.unread > 0) scheduleRefresh();
    return;
  }
  forgetReadHere(chatId);
  if (chat.unread > 0) {
    chat.unread = 0;
    renderChatList();
  }
}

function onReaction(chatId: string, messageId: string, from: string, type: ReactionKind | null) {
  const message = findMessage(chatId, messageId);
  if (!message) return;
  setReaction(message, from, type);
  rerenderRow(message);
}

function onReactions(chatId: string, messageId: string, reactions: ReactionItem[]) {
  const message = findMessage(chatId, messageId);
  if (!message) return;
  message.reactions = reactions;
  rerenderRow(message);
}

/** A chat's messages have to be loaded again; what is being typed stays. */
function onChatReset(chatId: string) {
  state.messages.delete(chatId);
  state.hasOlder.delete(chatId);
  if (state.activeChatId !== chatId) return;
  state.drafts.set(chatId, ui.input.value);
  state.activeChatId = null;
  void openChat(chatId);
}

function onUnsend(chatId: string, messageId: string) {
  const message = findMessage(chatId, messageId);
  if (message && !message.unsent) {
    Object.assign(message, {
      unsent: true,
      text: "",
      preview: message.isMine ? "你已收回訊息" : "已收回訊息",
      media: undefined,
      sticker: undefined,
      stickerUrl: undefined,
      reactions: undefined,
    });
    rerenderRow(message);
  }
  scheduleRefresh(); // the chat list may be showing it as the last message
}

async function sendReaction(message: MessageItem, type: ReactionKind | null) {
  const me = state.profile?.mid;
  if (!me) return;
  const before = message.reactions;
  setReaction(message, me, type);
  rerenderRow(message);
  try {
    await request("messages.react", { chatId: message.chatId, messageId: message.id, type });
  } catch (e) {
    message.reactions = before;
    rerenderRow(message);
    toast(`無法送出反應：${errText(e)}`);
  }
}

const canForward = (message: MessageItem) =>
  (message.contentType === "NONE" && !!message.text && !message.decryptFailed) ||
  (message.contentType === "STICKER" && !!message.sticker?.packageId) ||
  !!message.media;

function openMessageMenu(e: MouseEvent, message: MessageItem) {
  if (message.pending || message.failed || !isSentId(message.id)) return;
  e.preventDefault();
  const items: MenuItem[] = [];
  if (!message.unsent) {
    const mine = message.reactions?.find((r) => r.from === state.profile?.mid)?.type;
    items.push(...REACTIONS.map(({ type, emoji, label }) => ({
      icon: emoji,
      label: mine === type ? `${label}（再按一次收回）` : label,
      active: mine === type,
      action: () => void sendReaction(message, mine === type ? null : type),
    })));
    if (mine) items.push({ label: "收回我的反應", action: () => void sendReaction(message, null) });
    items.push({ label: "回覆", action: () => startReply(message) });
    if (message.contentType === "NONE" && message.text) {
      items.push({
        label: "複製文字",
        action: () => {
          navigator.clipboard.writeText(message.text).then(
            () => toast("已複製"),
            (err) => toast(`無法複製：${errText(err)}`),
          );
        },
      });
    }
    if (canForward(message)) items.push({ label: "轉傳", action: () => void forwardMessage(message) });
    if (message.media) items.push({ label: "另存新檔", action: () => void saveMessageFile(message, toast) });
    // LINE does not allow 收回 in chats with official accounts or in the old multi-person rooms.
    const official = state.chats.find((c) => c.id === message.chatId)?.official;
    const canUnsend = message.isMine && !official && !message.chatId.startsWith("r") &&
      Date.now() - message.createdTime < unsendWindowMs();
    if (canUnsend) items.push({ label: "收回", action: () => void unsendMessage(message) });
  }
  items.push({ label: "刪除（只刪除這台電腦上的）", action: () => void deleteLocally(message) });
  showMenu(e.clientX, e.clientY, items);
}

// ---------- reply, forward, unsend, delete ----------

function startReply(message: MessageItem) {
  state.replies.set(message.chatId, message);
  renderReplyBar();
  ui.input.focus();
}

function cancelReply() {
  if (state.activeChatId) state.replies.delete(state.activeChatId);
  renderReplyBar();
}

function renderReplyBar() {
  const reply = state.activeChatId ? state.replies.get(state.activeChatId) : undefined;
  ui.replyBar.hidden = !reply;
  if (!reply) return;
  const who = reply.isMine ? "自己" : reply.fromName ?? memberName(reply.chatId, reply.from);
  ui.replyTo.textContent = `回覆 ${who}`;
  ui.replySnippet.textContent = snippetOf(reply);
}

async function forwardMessage(message: MessageItem) {
  if (!state.friends) await Promise.race([loadFriends(), sleep(3000)]);
  const listed = new Set(state.chats.map((c) => c.id));
  const others = (state.friends ?? [])
    .filter((f) => !f.official && !listed.has(f.mid))
    .sort((a, b) => a.name.localeCompare(b.name, "zh-TW"))
    .map((f): ChatSummary => ({ id: f.mid, type: "USER", name: f.name, picture: f.picture, unread: 0, lastText: "", lastTime: 0 }));
  const target = await pickChat([...state.chats, ...others], "轉傳到…", (name, picture) => avatar(name, picture, "small"));
  if (!target) return;
  try {
    let sent: MessageItem;
    if (message.contentType === "NONE") {
      sent = await request<MessageItem>("messages.send", { chatId: target.id, text: message.text });
    } else if (message.contentType === "STICKER" && message.sticker) {
      sent = await request<MessageItem>("messages.sendSticker", { chatId: target.id, ...message.sticker });
    } else {
      toast("正在準備要轉傳的檔案…");
      const file = await loadMedia(message.id, false);
      sent = await request<MessageItem>("messages.sendFile", { chatId: target.id, path: file.path, name: file.name });
    }
    // Without its id it could show up twice; LINE's own report of it is on the way.
    if (isSentId(sent.id)) onIncomingMessage(sent);
    toast(`已轉傳到「${target.name}」`);
  } catch (e) {
    toast(`轉傳失敗：${errText(e)}`);
  }
}

async function unsendMessage(message: MessageItem) {
  const ok = await confirm("收回後，聊天裡的所有人都看不到這則訊息。", {
    title: "收回訊息",
    kind: "warning",
    okLabel: "收回",
    cancelLabel: "取消",
  });
  if (!ok) return;
  try {
    await request("messages.unsend", { chatId: message.chatId, messageId: message.id });
    onUnsend(message.chatId, message.id);
  } catch (e) {
    const text = errText(e);
    toast(
      /MESSAGE_NOT_DESTRUCTIBLE/.test(text)
        ? "LINE 不允許收回這則訊息。官方帳號的聊天和舊式多人聊天室都不能收回；" +
          "台灣、日本、泰國的帳號只能收回 1 小時內的訊息（LINE Premium 是 7 天）。"
        : `無法收回：${text}`,
    );
  }
}

async function deleteLocally(message: MessageItem) {
  const ok = await confirm("只會從這台電腦刪除。聊天裡的其他人，和你手機上的 LINE 都還看得到。", {
    title: "刪除訊息",
    kind: "warning",
    okLabel: "刪除",
    cancelLabel: "取消",
  });
  if (!ok) return;
  hideMessage(message.id);
  if (state.replies.get(message.chatId)?.id === message.id) cancelReply();
  search.refresh();
  rerenderKeepingScroll();
}

function onMessageContextMenu(e: MouseEvent) {
  // Selected text keeps the normal menu, for copying part of a message.
  if (window.getSelection()?.toString()) return;
  const row = (e.target as HTMLElement).closest<HTMLElement>(".msg[data-id]");
  const chatId = state.activeChatId;
  const message = row && chatId ? state.messages.get(chatId)?.find((m) => m.id === row.dataset.id) : undefined;
  if (message) openMessageMenu(e, message);
}

// ---------- sending ----------

let localSeq = 0;

/** Shows a message we are about to send, before LINE has it. */
function addLocal(chatId: string, fields: Partial<MessageItem>): MessageItem {
  const now = Date.now();
  const local: MessageItem = {
    id: `local-${++localSeq}`,
    chatId,
    from: state.profile?.mid ?? "",
    isMine: true,
    contentType: "NONE",
    text: "",
    preview: "",
    createdTime: now,
    deliveredTime: now,
    pending: true,
    ...fields,
  };
  const list = state.messages.get(chatId) ?? [];
  list.push(local);
  state.messages.set(chatId, list);
  if (state.activeChatId === chatId) {
    renderMessages();
    scrollToBottom();
  }
  return local;
}

/** Replaces a local message with what LINE accepted, or marks it as failed. */
function settleLocal(local: MessageItem, sent: MessageItem | null, error?: unknown) {
  const list = state.messages.get(local.chatId) ?? [];
  if (sent) {
    const index = list.indexOf(local);
    const known = list.some((m) => m.id === sent.id);
    if (index >= 0 && known) list.splice(index, 1);
    else if (index >= 0) list[index] = sent;
    // Something else of ours, sent from the phone at the same moment, was taken for this one.
    else if (!known && isSentId(sent.id)) upsertMessage(sent);
    if (local.localUrl) URL.revokeObjectURL(local.localUrl);
    touchChat(sent, false);
  } else {
    local.pending = false;
    local.failed = errText(error);
  }
  if (state.activeChatId === local.chatId) renderMessages();
}

async function sendCurrent() {
  const chatId = state.activeChatId;
  const text = ui.input.value;
  if (!chatId || !state.profile || !text.trim()) return;
  const replyTo = state.replies.get(chatId)?.id;
  const mentions = mentionPicker.mentionsIn(text);
  ui.input.value = "";
  mentionPicker.close();
  state.drafts.delete(chatId);
  state.replies.delete(chatId);
  renderReplyBar();
  autoGrow();
  const local = addLocal(chatId, { text, preview: text, replyTo, mentions: mentions.length ? mentions : undefined });
  try {
    settleLocal(local, await request<MessageItem>("messages.send", { chatId, text, replyTo, mentions }));
  } catch (e) {
    settleLocal(local, null, e);
    toast(`傳送失敗：${errText(e)}`);
  }
}

async function sendSticker(sticker: StickerInfo) {
  const chatId = state.activeChatId;
  if (!chatId || !state.profile) return;
  const replyTo = state.replies.get(chatId)?.id;
  state.replies.delete(chatId);
  renderReplyBar();
  const local = addLocal(chatId, {
    contentType: "STICKER",
    sticker,
    stickerUrl: stickerImage(sticker.stickerId, sticker.animated),
    preview: sticker.text ? `[貼圖] ${sticker.text.replace(/\s+/g, " ")}` : "[貼圖]",
    replyTo,
  });
  try {
    settleLocal(local, await request<MessageItem>("messages.sendSticker", { chatId, ...sticker, replyTo }));
  } catch (e) {
    settleLocal(local, null, e);
    toast(`貼圖傳送失敗：${errText(e)}`);
  }
}

interface Outgoing {
  name: string;
  path?: string;
  data?: string;
  localUrl?: string;
  /** Make this video smaller first. */
  shrink?: Shrink;
}

// The same rules the sidecar uses to pick how a file is sent.
const IMAGE_NAME = /\.(jpe?g|png|gif)$/i;
const VIDEO_NAME = /\.(mp4|mov|m4v)$/i;
const CONTENT_TYPE_OF: Record<MediaKind, string> = { image: "IMAGE", video: "VIDEO", audio: "AUDIO", file: "FILE" };
const PREVIEW_OF: Record<MediaKind, string> = { image: "[圖片]", video: "[影片]", audio: "[語音訊息]", file: "[檔案]" };

const kindOfName = (name: string): MediaKind =>
  IMAGE_NAME.test(name) ? "image" : VIDEO_NAME.test(name) ? "video" : "file";
const baseName = (path: string) => path.split(/[\\/]/).pop() || path;

type Upload = "waiting" | "starting" | { shrunk: number } | { sent: number; total: number };
/** Files on their way, by the id of the message that stands for them. */
const uploads = new Map<string, Upload>();

function setUpload(id: string, upload: Upload) {
  if (!uploads.has(id)) return; // over and done with
  uploads.set(id, upload);
  const old = ui.messages.querySelector(`.msg[data-id="${CSS.escape(id)}"] .upload`);
  // Drawn into the same elements: a click on 取消 must not land on one that was just replaced.
  if (old) paintUpload(old, upload);
}

/** How far a file has got: a bar, and the same in words. */
function uploadProgress(id: string): HTMLElement {
  const box = el("div", "upload");
  const bar = el("div", "upload-bar");
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-label", "傳送進度");
  bar.append(el("div", "upload-fill"));
  const cancel = el("button", "upload-cancel", "取消");
  cancel.type = "button";
  cancel.addEventListener("click", (e) => {
    e.stopPropagation();
    cancelVideo(id);
  });
  const line = el("div", "upload-line");
  line.append(el("div", "upload-text"), cancel);
  box.append(bar, line);
  paintUpload(box, uploads.get(id));
  return box;
}

function paintUpload(box: Element, upload: Upload | undefined) {
  const bar = box.querySelector<HTMLElement>(".upload-bar")!;
  const fill = box.querySelector<HTMLElement>(".upload-fill")!;
  const shrinking = typeof upload === "object" && "shrunk" in upload;
  let percent: number | undefined;
  let text = "傳送中…";
  if (upload === "waiting") text = "等前面的檔案傳完…";
  else if (upload === "starting") text = "準備中…";
  else if (upload && "shrunk" in upload) {
    percent = Math.min(100, Math.floor(upload.shrunk));
    text = `壓縮影片中… ${percent}%`;
  } else if (upload) {
    percent = Math.floor((upload.sent / upload.total) * 100);
    // Everything is out, but LINE has yet to turn it into a message.
    text = percent < 100 ? `${percent}%．${formatSize(upload.sent)} / ${formatSize(upload.total)}` : "快好了，等 LINE 處理…";
  }
  fill.style.width = `${percent ?? 0}%`;
  if (percent === undefined) bar.removeAttribute("aria-valuenow");
  else bar.setAttribute("aria-valuenow", String(percent));
  box.querySelector(".upload-text")!.textContent = text;
  box.querySelector<HTMLElement>(".upload-cancel")!.hidden = !shrinking;
}

async function sendFiles(chatId: string, files: Outgoing[]) {
  if (!state.profile || !files.length) return;
  const locals = files.map((file) => {
    const kind = kindOfName(file.name);
    return addLocal(chatId, {
      contentType: CONTENT_TYPE_OF[kind],
      media: { kind, name: file.name },
      preview: kind === "file" ? `[檔案] ${file.name}` : PREVIEW_OF[kind],
      localUrl: file.localUrl,
    });
  });
  for (const { id } of locals) {
    uploads.set(id, "waiting");
    setUpload(id, "waiting"); // they are on screen already
  }
  // One at a time, so they arrive in the order they were chosen.
  for (const [i, file] of files.entries()) {
    const { id } = locals[i];
    let { path } = file;
    if (path && file.shrink) {
      setUpload(id, { shrunk: 0 });
      try {
        path = (await shrinkVideo(id, path, file.shrink, (percent) => setUpload(id, { shrunk: percent }))).path;
      } catch (e) {
        uploads.delete(id);
        if (errText(e) === "cancelled") {
          removeLocal(locals[i]);
          renderMessages();
          continue;
        }
        settleLocal(locals[i], null, e);
        toast(`「${file.name}」沒有傳送：${errText(e)}${file.shrink.originalFits ? "。可以再傳一次，選「原本的畫質」" : ""}`);
        continue;
      }
    }
    setUpload(id, "starting");
    try {
      const sent = await request<MessageItem>("messages.sendFile", {
        chatId,
        path,
        data: file.data,
        name: file.name,
        uploadId: id,
      });
      uploads.delete(id);
      settleLocal(locals[i], sent);
    } catch (e) {
      uploads.delete(id);
      settleLocal(locals[i], null, e);
      toast(`「${file.name}」傳送失敗：${errText(e)}`);
    } finally {
      if (file.shrink) forgetVideo(id);
    }
  }
}

/** Sends files from this computer, after asking about large videos and, for dropped files, at all. */
async function sendPaths(chatId: string, paths: string[], confirmFirst: boolean) {
  if (!paths.length) return;
  const videos = paths.filter((path) => VIDEO_NAME.test(path));
  const chatName = state.chats.find((c) => c.id === chatId)?.name ?? "這個聊天";
  const plans = videos.length ? await askQuality(videos, chatName) : undefined;
  if (plans === null) return;
  // The question about the quality names the chat too, so for videos alone one question is enough.
  const askedAll = plans && paths.length === videos.length;
  if (confirmFirst && !askedAll && !(await confirmSend(chatId, paths.length, "檔案"))) return;
  await sendFiles(chatId, paths.map((path) => ({ path, name: baseName(path), shrink: plans?.get(path) })));
}

async function pickFiles() {
  const chatId = state.activeChatId;
  if (!chatId) return;
  const picked = await open({ multiple: true, directory: false, title: "選擇要傳送的圖片或檔案" });
  await sendPaths(chatId, Array.isArray(picked) ? picked : picked ? [picked] : [], false);
}

function confirmSend(chatId: string, count: number, what: string): Promise<boolean> {
  const name = state.chats.find((c) => c.id === chatId)?.name ?? "這個聊天";
  return confirm(`要把${count > 1 ? ` ${count} 個` : ""}${what}傳送到「${name}」嗎？`, {
    title: "傳送",
    kind: "info",
    okLabel: "傳送",
    cancelLabel: "取消",
  });
}

async function dropFiles(paths: string[]) {
  const chatId = state.activeChatId;
  if (!chatId || !paths.length) return;
  await sendPaths(chatId, paths, true);
}

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function pasteImages(files: File[]) {
  const chatId = state.activeChatId;
  if (!chatId) return;
  const images = files.filter((file) => file.size <= MAX_PASTE_BYTES);
  if (images.length < files.length) toast("超過 20 MB 的圖片，請改用「傳送圖片或檔案」按鈕");
  if (!images.length || !(await confirmSend(chatId, images.length, "貼上的圖片"))) return;
  const outgoing: Outgoing[] = [];
  for (const file of images) {
    const ext = file.type === "image/jpeg" ? ".jpg" : file.type === "image/gif" ? ".gif" : ".png";
    outgoing.push({
      name: `image-${Date.now()}-${outgoing.length + 1}${ext}`,
      data: await toBase64(file),
      localUrl: URL.createObjectURL(file),
    });
  }
  await sendFiles(chatId, outgoing);
}

function removeLocal(message: MessageItem) {
  const list = state.messages.get(message.chatId);
  if (list) state.messages.set(message.chatId, list.filter((m) => m !== message));
  if (message.localUrl) URL.revokeObjectURL(message.localUrl);
}

function onFailedClick(message: MessageItem) {
  removeLocal(message);
  if (message.contentType === "NONE") {
    ui.input.value = message.text;
    const original = message.replyTo ? findMessage(message.chatId, message.replyTo) : undefined;
    if (original) state.replies.set(message.chatId, original);
    renderReplyBar();
    autoGrow();
    ui.input.focus();
  }
  renderMessages();
}

function autoGrow() {
  const input = ui.input;
  input.style.height = "auto";
  // scrollHeight leaves out the border, which this box's border-box height includes.
  const needed = input.scrollHeight + (input.offsetHeight - input.clientHeight);
  input.style.height = `${Math.min(needed, 160)}px`;
  // A scrollbar only once the text is taller than the box can grow.
  input.style.overflowY = needed > 160 ? "auto" : "hidden";
}

// ---------- settings ----------

function openSettingsMenu() {
  const rect = ui.settingsBtn.getBoundingClientRect();
  const check = (on: boolean) => (on ? "✓ " : "　 ");
  showMenu(rect.left, rect.bottom + 4, [
    {
      label: `${check(notifySettings.enabled)}新訊息通知`,
      action: () => {
        setNotifySetting("enabled", !notifySettings.enabled);
        toast(notifySettings.enabled ? "已開啟新訊息通知" : "已關閉新訊息通知");
      },
    },
    {
      label: `${check(notifySettings.preview)}通知裡顯示訊息內容`,
      action: () => setNotifySetting("preview", !notifySettings.preview),
    },
    {
      label: `${check(callSettings.ring)}來電時響鈴，並把視窗跳到最前面`,
      action: () => setRing(!callSettings.ring),
    },
    {
      label: `${check(traySettings.closeToTray)}關閉視窗時縮到系統匣（繼續收通知）`,
      action: () => {
        setCloseToTray(!traySettings.closeToTray);
        toast(
          traySettings.closeToTray
            ? "關閉視窗後會留在右下角的系統匣，要完全結束請在圖示上按右鍵選「結束」"
            : "關閉視窗就會結束程式",
        );
      },
    },
    { label: "　 通話的麥克風與喇叭…", action: () => chooseDevices() },
    {
      label: `${check(updateSettings.auto)}自動下載新版本`,
      action: () => {
        setAutoUpdate(!updateSettings.auto);
        toast(updateSettings.auto ? "有新版本會自動下載，裝好前會先問你" : "不會再自動檢查更新");
      },
    },
    { label: "　 檢查更新", action: () => void checkForUpdate() },
  ]);
}

/** The first time the window goes to the tray, says where it went and how to quit for real. */
function onHiddenToTray() {
  if (inCall()) {
    void notifyAboutApp("通話還在繼續", "視窗縮到右下角的系統匣了。要掛斷，請點系統匣的圖示打開視窗，再按「掛斷」。");
    return;
  }
  if (localStorage.getItem("trayHintShown")) return;
  localStorage.setItem("trayHintShown", "1");
  void notifyAboutApp(
    "Line Desktop Rust 還在執行",
    "視窗縮到右下角的系統匣了，新訊息一樣會通知。要完全結束，請在系統匣圖示上按右鍵選「結束」。",
  );
}

// ---------- logout ----------

let logoutArmed: number | undefined;

function disarmLogout() {
  clearTimeout(logoutArmed);
  logoutArmed = undefined;
  ui.logoutBtn.textContent = "登出";
  ui.logoutBtn.classList.remove("danger");
}

async function onLogoutClick() {
  if (logoutArmed === undefined) {
    ui.logoutBtn.textContent = "確定登出？";
    ui.logoutBtn.classList.add("danger");
    toast("再按一次就會登出，下次要重新掃描 QR code。只是要關閉的話，直接關掉視窗就好，會保持登入。");
    logoutArmed = window.setTimeout(disarmLogout, 5000);
    return;
  }
  disarmLogout();
  ui.logoutBtn.disabled = true;
  try {
    await request("logout");
  } catch (e) {
    toast(`登出時發生錯誤：${errText(e)}`);
  }
  ui.logoutBtn.disabled = false;
  resetState();
  showLogin("已登出，這台電腦上的登入資料和下載的檔案都已清除。");
}

// ---------- events from LINE ----------

async function enterMain(profile: Profile) {
  state.profile = profile;
  loadPins(profile.mid);
  loadLocal(profile.mid);
  picker.setAccount(profile.mid);
  ui.meName.textContent = profile.displayName;
  ui.meAvatar.replaceChildren(avatar(profile.displayName, profile.picture, "small"));
  ui.loginView.hidden = true;
  ui.mainView.hidden = false;
  showEmptyConversation();
  await refreshChats();
  // Ready for the 好友 tab and the search.
  loadPeople();
}

function handleEvent(event: LineEvent) {
  switch (event.event) {
    case "login.qr":
      void showQr(event.data.url);
      break;
    case "login.pincode":
      showPin(event.data.pincode);
      break;
    case "login.success":
      void enterMain(event.data.profile);
      break;
    case "login.failed": {
      const resumable = event.data.resumable === true;
      showLogin(loginFailedText(event.data.message, resumable), resumable);
      break;
    }
    case "session.expired":
      resetState();
      showLogin(`登入已失效，請重新登入。（${event.data.message}）`);
      break;
    case "message":
      if (state.profile) onIncomingMessage(event.data);
      break;
    case "upload":
      setUpload(event.data.uploadId, { sent: event.data.sent, total: event.data.total });
      break;
    case "read":
      onRead(event.data.chatId, event.data.reader, event.data.messageId);
      break;
    case "checked":
      onChecked(event.data.chatId, event.data.messageId);
      break;
    case "reaction":
      onReaction(event.data.chatId, event.data.messageId, event.data.from, event.data.type);
      break;
    case "reactions":
      onReactions(event.data.chatId, event.data.messageId, event.data.reactions);
      break;
    case "chat":
      if (state.profile) onChatNews(event.data);
      break;
    case "chats.changed":
      if (state.profile) scheduleRefresh();
      break;
    case "chat.reset":
      onChatReset(event.data.chatId);
      break;
    case "unsend":
      onUnsend(event.data.chatId, event.data.messageId);
      break;
    case "call.state":
      onCallState(event.data);
      break;
    case "call.audio":
      onCallSound(event.data);
      break;
    case "call.missed":
      onMissedCall(event.data);
      break;
  }
}

// Failures that mean LINE could not be reached at all (no network, a network that blocks LINE,
// a VPN switched off), rather than LINE turning the saved login down.
const NETWORK_ERROR =
  /timed? ?out|timeout|aborted|error sending request|dns error|lookup address|connect error|connection (refused|reset|closed|aborted)|network|unreachable|os error 1\d{4}/i;
const RETRY_MIN_MS = 10_000;
const RETRY_MAX_MS = 60_000;

let restoreRetry: number | undefined;
let retryDelay = RETRY_MIN_MS;
let waitingForNetwork = false;

/** Restores the saved login. `auto`: a retry the app makes by itself while LINE is unreachable. */
async function restore(auto = false) {
  clearTimeout(restoreRetry);
  if (auto) {
    ui.loginStatus.textContent = "正在重新連線 LINE…（登入資料還在，不用重新掃描 QR code）";
  } else {
    retryDelay = RETRY_MIN_MS;
    showLogin("正在檢查登入狀態…");
  }
  ui.loginBtn.disabled = true;
  try {
    const result = await request<RestoreResult>("session.restore");
    if (result.loggedIn && result.profile) {
      waitingForNetwork = false;
      await enterMain(result.profile);
      return;
    }
    if (result.error && NETWORK_ERROR.test(result.error)) showUnreachable();
    else if (result.error) showLogin(`沒辦法恢復上次的登入：${result.error}`, true);
    else showLogin(result.notice ?? "");
  } catch (e) {
    showLogin(`無法啟動 LINE 連線程式：${errText(e)}`, true);
  }
}

/** LINE's servers did not answer: say so plainly and keep trying, with the saved login kept. */
function showUnreachable() {
  showLogin(
    "連不上 LINE 的伺服器。請確認網路正常；如果這個網路要開 VPN 才能用 LINE，請先開 VPN。" +
      "登入資料都還在，連得上之後會自動登入，不用重新掃描 QR code。",
    true,
  );
  // QR login needs the network too, and starting one would throw the saved login away.
  ui.loginBtn.disabled = true;
  waitingForNetwork = true;
  clearTimeout(restoreRetry);
  restoreRetry = window.setTimeout(() => {
    if (waitingForNetwork && !ui.loginView.hidden) void restore(true);
  }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
}

function bindUi() {
  ui.stickerBtn.innerHTML = ICONS.sticker;
  ui.attachBtn.innerHTML = ICONS.attach;
  initViewer(
    {
      root: ui.viewer,
      title: ui.viewerTitle,
      body: ui.viewerBody,
      save: ui.viewerSave,
      close: ui.viewerClose,
      previous: byId<HTMLButtonElement>("viewer-previous"),
      next: byId<HTMLButtonElement>("viewer-next"),
    },
    toast,
  );
  initProfiles({
    openChat: openChatWith,
    call: (mid) => void startCall(mid),
    added: () => {
      friendsLoadedAt = 0;
      if (state.friends) void loadFriends();
    },
    mention: (person) => mentionPicker.insert(person),
    drawText: appendMessageText,
    toast,
  });
  initUpdates(
    {
      bar: byId("update-bar"),
      text: byId("update-text"),
      install: byId<HTMLButtonElement>("update-install"),
      later: byId<HTMLButtonElement>("update-later"),
    },
    {
      toast,
      busy: () => {
        if (inCall()) return "正在通話，掛斷後再更新。";
        for (const list of state.messages.values()) if (list.some((m) => m.pending)) return "還有訊息或檔案正在傳送，傳完再更新。";
        return null;
      },
    },
  );
  initNotes({ me: () => state.profile?.mid, openProfile, drawText: appendMessageText, toast });
  initAlbums({ memberName, toast });
  ui.meAvatar.addEventListener("click", () => {
    const me = state.profile;
    if (me) openProfile({ mid: me.mid, name: me.displayName, picture: me.picture });
  });
  // The list gets shorter when a notice or the call bar appears: stay at the newest message.
  let listHeight = ui.messages.clientHeight;
  new ResizeObserver(() => {
    const { scrollHeight, scrollTop, clientHeight } = ui.messages;
    const wasAtBottom = scrollHeight - scrollTop - listHeight < 80;
    listHeight = clientHeight;
    if (wasAtBottom) scrollToBottom();
  }).observe(ui.messages);

  initCalls({
    me: () => state.profile?.mid,
    person: (mid) => state.chats.find((c) => c.id === mid),
    openChat: (mid) => {
      if (state.chats.some((c) => c.id === mid)) void openChat(mid);
    },
    toast,
    changed: refreshGroupCall,
  });
  initGroupCall((chatId) => void startCall(chatId));

  ui.loginBtn.addEventListener("click", () => void startQrLogin());
  ui.retryBtn.addEventListener("click", () => void restore());
  // Windows says the network changed (a VPN or Wi-Fi connected): try again right away.
  window.addEventListener("online", () => {
    if (waitingForNetwork && !ui.loginView.hidden) void restore(true);
  });
  ui.refreshBtn.addEventListener("click", () => {
    // Member lists reload too, for people who joined or left.
    state.members.clear();
    state.groups = null;
    friendsLoadedAt = 0;
    if (state.filter.trim() || state.tab === "friends") loadPeople();
    const chatId = state.activeChatId;
    if (chatId && hasMembers(chatId)) loadMembers(chatId).catch((e) => console.warn("members failed", e));
    void refreshChats();
  });
  ui.logoutBtn.addEventListener("click", () => void onLogoutClick());
  ui.search.addEventListener("input", () => {
    state.filter = ui.search.value;
    if (state.filter.trim()) loadPeople();
    renderChatList();
    renderFriends();
  });
  ui.readToggle.checked = state.sendReadReceipts;
  ui.readToggle.addEventListener("change", () => {
    state.sendReadReceipts = ui.readToggle.checked;
    localStorage.setItem("sendReadReceipts", String(state.sendReadReceipts));
    if (state.sendReadReceipts && nearBottom()) markActiveChatRead();
  });
  ui.markAllRead.addEventListener("click", () => void markAllRead());
  ui.chatList.addEventListener("click", (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>(".chat-item");
    const id = item?.dataset.id;
    if (id) openById(id);
  });
  ui.tabChats.addEventListener("click", () => showTab("chats"));
  ui.tabFriends.addEventListener("click", () => showTab("friends"));
  ui.chatList.addEventListener("contextmenu", onChatContextMenu);
  ui.messages.addEventListener("contextmenu", onMessageContextMenu);
  ui.settingsBtn.addEventListener("click", openSettingsMenu);
  ui.replyCancel.addEventListener("click", () => {
    cancelReply();
    ui.input.focus();
  });
  ui.jumpBottom.addEventListener("click", () => {
    scrollToBottom();
    state.unseenBelow = 0;
    updateJumpButton();
    markActiveChatRead();
  });
  ui.messages.addEventListener(
    "scroll",
    () => {
      updateJumpButton();
      // Older messages load by themselves when scrolling reaches the top.
      const chatId = state.activeChatId;
      if (chatId && ui.messages.scrollTop < 150 && state.hasOlder.get(chatId) && !state.loadingOlder) {
        void loadOlder();
      }
    },
    { passive: true },
  );
  window.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
      if (!ui.mainView.hidden && state.activeChatId) {
        e.preventDefault();
        search.open();
      }
    }
  });
  ui.composer.addEventListener("submit", (e) => {
    e.preventDefault();
    void sendCurrent();
  });
  ui.stickerBtn.addEventListener("click", () => picker.toggle());
  ui.attachBtn.addEventListener("click", () => {
    pickFiles().catch((e) => toast(`無法選擇檔案：${errText(e)}`));
  });
  ui.input.addEventListener("keydown", (e) => {
    // With the @mention list open, arrows move in it and Enter or Tab picks a name.
    if (mentionPicker.handleKey(e)) return;
    // isComposing / 229: Enter that confirms an IME candidate (注音、倉頡…) must not send.
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void sendCurrent();
    } else if (e.key === "Escape") {
      if (picker.isOpen) picker.close();
      else if (state.activeChatId && state.replies.has(state.activeChatId)) cancelReply();
    }
  });
  ui.input.addEventListener("input", autoGrow);
  ui.input.addEventListener("paste", (e) => {
    const images = [...(e.clipboardData?.files ?? [])].filter((file) => file.type.startsWith("image/"));
    if (!images.length) return;
    e.preventDefault();
    void pasteImages(images);
  });
  window.addEventListener("focus", () => {
    if (nearBottom()) markActiveChatRead();
  });
  // The browser's own right-click menu (reload, back…) makes no sense in an app; text fields
  // and selected text keep theirs for copy and paste. Development builds keep it for Inspect.
  document.addEventListener("contextmenu", (e) => {
    if (import.meta.env.DEV || e.defaultPrevented) return;
    const target = e.target as HTMLElement;
    if (target.closest("input, textarea") || window.getSelection()?.toString()) return;
    e.preventDefault();
  });
}

async function bindDragDrop() {
  await getCurrentWebview().onDragDropEvent((event) => {
    const p = event.payload;
    // Dropped on a dialog (somebody writing a note), files must not go to the chat behind it.
    const canDrop = !!state.activeChatId && !ui.mainView.hidden && !document.querySelector(".dialog-backdrop");
    if (p.type === "enter") {
      ui.dropOverlay.hidden = !canDrop || !p.paths.length;
    } else if (p.type === "leave") {
      ui.dropOverlay.hidden = true;
    } else if (p.type === "drop") {
      ui.dropOverlay.hidden = true;
      if (canDrop) dropFiles(p.paths).catch((e) => toast(`無法傳送：${errText(e)}`));
    }
  });
}

async function boot() {
  bindUi();
  await bindDragDrop();
  await initTray(onHiddenToTray).catch((e) => console.warn("tray setup failed", e));
  await onLineEvent(handleEvent);
  await onSidecarLog((line) => console.debug("[sidecar]", line));
  await onSidecarExit(() => {
    dropCall("LINE 連線程式意外結束了，通話中斷。");
    showBanner("LINE 連線程式意外結束了。", "重新啟動", async () => {
      ui.banner.hidden = true;
      try {
        await restartSidecar();
        resetState();
        await restore();
      } catch (e) {
        toast(`無法重新啟動：${errText(e)}`);
        ui.banner.hidden = false;
      }
    });
  });
  await restore();
}

void boot();
