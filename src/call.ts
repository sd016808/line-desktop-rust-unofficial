// Voice calls in the window, with a friend or in a group: the card for a call that comes in, and
// the bar at the top during a call. The sidecar (sidecar/src/call.ts) runs the call and reports its
// progress; this module shows it, and connects the microphone and the speaker.
import { invoke } from "@tauri-apps/api/core";
import { confirm } from "@tauri-apps/plugin-dialog";
import { type CallSound, type CallState, type MissedCall, request, sendNotice } from "./api";
import { CallAudio } from "./call-audio";
import { chooseDevices } from "./call-devices";
import { pickFromList } from "./dialog";
import { avatar, byId, errText, formatDuration, ICONS } from "./dom";
import { flashTaskbar, notifyAboutApp } from "./notify";

export interface CallHost {
  /** This account. */
  me(): string | undefined;
  /** How the app shows a friend or a group, if it knows them. */
  person(mid: string): { name: string; picture?: string } | undefined;
  openChat(mid: string): void;
  toast(text: string): void;
  /** A call has begun, has got further, or is over. */
  changed(): void;
}

interface Call {
  /** The id is empty until LINE is asked: the microphone is opened first. */
  state: CallState;
  audio: CallAudio;
  /** Answered here; the sidecar may not have said so yet. */
  answering: boolean;
  /** When the two sides got through to each other. */
  since: number;
}

const ui = {
  bar: byId("call-bar"),
  person: byId<HTMLButtonElement>("call-person"),
  avatar: byId("call-avatar"),
  name: byId("call-name"),
  status: byId("call-status"),
  warning: byId("call-warning"),
  people: byId<HTMLButtonElement>("call-people"),
  mute: byId<HTMLButtonElement>("call-mute"),
  devices: byId<HTMLButtonElement>("call-devices"),
  end: byId<HTMLButtonElement>("call-end"),
  card: byId("call-card"),
  cardAvatar: byId("caller-avatar"),
  cardName: byId("caller-name"),
  decline: byId<HTMLButtonElement>("call-decline"),
  answer: byId<HTMLButtonElement>("call-answer"),
  quiet: byId<HTMLButtonElement>("call-quiet"),
};

/** Without any sound for this long, something is wrong with the connection or the microphone. */
const SILENT_MS = 8000;

const MISSED: Record<MissedCall["why"], string> = {
  busy: "剛剛打電話給你，你正在通話中。",
  unsupported: "打視訊電話給你，這裡還不能接，請用手機接。",
  failed: "打電話給你，但這裡接不起來，請用手機接。",
};

export const callSettings = {
  /** Ring, and bring the window to the front, when someone calls. */
  ring: localStorage.getItem("call.ring") !== "false",
};

export function setRing(on: boolean): void {
  callSettings.ring = on;
  localStorage.setItem("call.ring", String(on));
}

let host: CallHost;
/** The current call; one that is over stays here as long as the bar shows how it ended. */
let call: Call | null = null;
/** The id of the last call that ended here. The sidecar may still be reporting about it. */
let endedId = "";
let timer: number | undefined;

const isOver = (which: Call | null) => !which || which.state.phase === "ended";
export const inCall = () => !isOver(call);
/** The friend or group that is on the phone with this account. */
export const callPeer = () => (inCall() ? call!.state.peer : null);

// ---------- Showing it ----------

function who({ state }: Call): { name: string; picture?: string } {
  const unknown = state.group ? "群組" : "LINE 好友";
  return host.person(state.peer) ?? { name: state.name ?? unknown, picture: state.picture };
}

/** The others in a group's call. LINE's list can lag behind, but this account is in it for sure. */
const others = ({ members }: CallState) => members?.filter(({ mid }) => mid !== host.me());

function statusOf({ state, since }: Call): string {
  switch (state.phase) {
    case "calling":
      if (!state.id) return "正在打開麥克風…";
      return state.group ? "加入中…" : "撥打中…";
    case "ringing":
      return "響鈴中…";
    case "incoming":
    case "connecting":
      return "接通中…";
    case "active": {
      const count = others(state)?.length;
      const people = count === undefined ? "" : count ? `．${count + 1} 人` : "．目前只有你";
      return formatDuration(Date.now() - since) + people;
    }
    case "ended":
      return state.message ?? "通話結束";
  }
}

function warningOf({ state, audio, since }: Call): string {
  if (state.phase === "ended") return "";
  const them = state.group ? "大家" : "對方";
  if (audio.trouble.microphone) return `${them}聽不到你：${audio.trouble.microphone}`;
  if (audio.trouble.speaker) return `你聽不到${them}：${audio.trouble.speaker}`;
  if (state.phase !== "active") return "";
  const now = Date.now();
  // In a group nothing comes as long as nobody else talks.
  if (!state.group && now - Math.max(audio.receivedAt, since) > SILENT_MS) {
    return "收不到對方的聲音。可能是對方的網路不穩，或這裡的防火牆擋住了。";
  }
  if (!audio.muted && now - audio.heardAt > SILENT_MS) {
    return "你的麥克風沒有聲音。請看看它是不是靜音了，或按旁邊的喇叭圖示換一支。";
  }
  return "";
}

/** Brings the parts that keep changing up to date. */
function update(): void {
  if (!call) return;
  ui.status.textContent = statusOf(call);
  const warning = warningOf(call);
  if (ui.warning.textContent !== warning) ui.warning.textContent = warning;
  ui.avatar.classList.toggle("talking", call.state.phase === "active" && Date.now() - call.audio.talkedAt < 400);
}

function label(button: HTMLButtonElement, icon: string, text: string): void {
  button.innerHTML = icon; // from ICONS, never user data
  button.title = text;
  button.setAttribute("aria-label", text);
}

function render(): void {
  const incoming = call?.state.phase === "incoming" && !call.answering;
  ui.card.hidden = !incoming;
  ui.bar.hidden = !call || incoming;
  if (!call) return;
  const { name, picture } = who(call);
  ui.cardAvatar.replaceChildren(avatar(name, picture));
  ui.cardName.textContent = name;
  ui.avatar.replaceChildren(avatar(name, picture, "small"));
  ui.name.textContent = name;
  const over = isOver(call);
  const { group, members } = call.state;
  ui.bar.classList.toggle("over", over);
  ui.mute.hidden = ui.devices.hidden = over;
  ui.people.hidden = over || !group || !members;
  const { muted } = call.audio;
  label(ui.mute, muted ? ICONS.micOff : ICONS.mic, muted ? "取消靜音" : `靜音（${group ? "大家" : "對方"}聽不到你）`);
  ui.mute.setAttribute("aria-pressed", String(muted));
  label(ui.end, over ? ICONS.close : ICONS.hangUp, over ? "關閉" : group ? "離開通話" : "掛斷");
  ui.end.classList.toggle("hang-up", !over);
  update();
}

// ---------- What happens ----------

function begin(state: CallState): Call {
  // Someone calls while the microphone is still being opened for a call of our own.
  if (call && !isOver(call)) void call.audio.close();
  const next: Call = {
    state,
    audio: new CallAudio((piece) => sendNotice("call.audio", { id: next.state.id, ...piece })),
    answering: false,
    since: 0,
  };
  call = next;
  clearInterval(timer);
  timer = window.setInterval(update, 200);
  return next;
}

function dismiss(): void {
  call = null;
  render();
  host.changed();
}

/** Lets go of the microphone and shows how the call ended, if there is anything to say about it. */
function finish(ended: Call): void {
  const { state, audio, since } = ended;
  clearInterval(timer);
  endedId = state.id;
  // Neither got through nor failed: it was declined, given up, or answered on the phone.
  const plain = !since && !state.message;
  void audio.close(plain ? undefined : "over");
  if (plain) return dismiss();
  state.message ??= `${state.group ? "已離開群組通話" : "通話結束"}（${formatDuration(Date.now() - since)}）`;
  render();
  host.changed();
  window.setTimeout(() => {
    if (call === ended) dismiss();
  }, since ? 5000 : 8000);
}

/** Ends a call here, without waiting for the sidecar. */
function end(which: Call, message?: string): void {
  if (which !== call || isOver(which)) return;
  which.state = { ...which.state, phase: "ended", message };
  finish(which);
}

/** Ends the call when the sidecar no longer can: it has stopped, or the account has logged out. */
export function dropCall(message?: string): void {
  if (call) end(call, message);
}

const tellToHangUp = (id: string) =>
  request("call.hangup", { id }).catch((e) => host.toast(`沒辦法通知 LINE 掛斷：${errText(e)}`));

/** Hangs up, gives up calling, or declines. */
function hangUp(): void {
  if (!call || isOver(call)) return dismiss();
  const { id } = call.state;
  // Before LINE has been asked to call there is nobody to tell.
  if (id) void tellToHangUp(id);
  end(call);
}

/** Voice messages and videos would talk over the call. */
function pauseMedia(): void {
  for (const media of document.querySelectorAll<HTMLMediaElement>("audio, video")) media.pause();
}

/** Calls a friend, or joins the call of a group, which starts one if there is none. */
export async function startCall(peer: string): Promise<void> {
  if (inCall()) return host.toast("你已經在通話中。");
  const group = !peer.startsWith("u");
  const mine = begin({ id: "", peer, group, outgoing: true, phase: "calling" });
  render();
  host.changed();
  try {
    await mine.audio.openMicrophone();
  } catch (e) {
    const what = group ? "現在加入，大家會聽不到你說話。" : "現在打過去，對方會聽不到你說話。";
    const anyway = await confirm(`${errText(e)}\n\n${what}`, {
      title: group ? "群組通話" : "語音通話",
      kind: "warning",
      okLabel: group ? "還是要加入" : "還是要打",
      cancelLabel: "取消",
    }).catch(() => false);
    if (!anyway) return end(mine);
  }
  // Given up in the meantime, or someone else called.
  if (mine !== call || isOver(mine)) return;
  pauseMedia();
  try {
    await request("call.start", { chatId: peer });
  } catch (e) {
    end(mine, errText(e));
  }
}

async function answer(): Promise<void> {
  const mine = call;
  if (mine?.state.phase !== "incoming" || mine.answering) return;
  mine.answering = true;
  mine.audio.tone(null);
  pauseMedia();
  render();
  // Without a microphone one can still listen; the bar says what is wrong with it.
  mine.audio.openMicrophone().catch(() => {});
  try {
    await request("call.answer", { id: mine.state.id });
  } catch (e) {
    end(mine, errText(e));
  }
}

function ring(incoming: Call): void {
  const focused = document.hasFocus();
  // What is being typed in another program must not end up in a chat.
  if (!focused) (document.activeElement as HTMLElement | null)?.blur();
  if (callSettings.ring) {
    incoming.audio.tone("ringtone");
    invoke("raise_window").catch((e) => console.warn("raise_window failed", e));
  }
  ui.quiet.hidden = !callSettings.ring;
  flashTaskbar();
  if (!focused) void notifyAboutApp("LINE 來電", `${who(incoming).name} 打電話給你。`);
}

/** The call that the sidecar is reporting about: a new one if someone is calling. */
function callFor(state: CallState): Call | null {
  if (state.id === endedId) return null;
  if (call?.state.id === state.id) return call;
  if (state.phase === "ended") return null;
  if (!state.outgoing) return begin(state);
  // The call that is being made has got its id.
  if (call && !isOver(call) && !call.state.id) return call;
  // It was given up before it got one.
  void tellToHangUp(state.id);
  return null;
}

export function onCallState(state: CallState): void {
  const known = call;
  const current = callFor(state);
  if (!current) return;
  const before = current === known ? current.state.phase : null;
  current.state = state;
  if (state.phase !== before) {
    switch (state.phase) {
      case "incoming":
        ring(current);
        break;
      case "ringing":
        current.audio.tone("ringback");
        break;
      case "active":
        current.audio.tone(null);
        current.audio.sending = true;
        current.since = Date.now();
        break;
      case "ended":
        return finish(current);
    }
    host.changed();
  }
  render();
}

export function onCallSound({ id, at, frames }: CallSound): void {
  if (call?.state.id === id && !isOver(call)) call.audio.play(at, frames);
}

/** Who is in the group's call. */
function showPeople(): void {
  const members = call?.state.members;
  if (!members) return;
  void pickFromList(members, {
    title: `通話中（${members.length} 人）`,
    placeholder: "搜尋",
    empty: "找不到符合的人",
    name: ({ mid, name }) => host.person(mid)?.name ?? name ?? "成員",
    picture: ({ mid, picture }) => host.person(mid)?.picture ?? picture,
    detail: ({ mid }) => (mid === host.me() ? "你" : undefined),
    pickable: () => false,
    avatar: (name, picture) => avatar(name, picture, "small"),
    closeLabel: "關閉",
  });
}

export function onMissedCall({ peer, name, why, group }: MissedCall): void {
  const who = host.person(peer)?.name ?? name ?? "有人";
  const text = group
    ? `${peer === group ? "" : who}邀你加入「${host.person(group)?.name ?? "群組"}」的通話。打開那個群組，按「加入」就可以。`
    : who + MISSED[why];
  host.toast(text);
  flashTaskbar();
  if (!document.hasFocus()) void notifyAboutApp("LINE 來電", text);
}

export function initCalls(value: CallHost): void {
  host = value;
  label(ui.devices, ICONS.speaker, "麥克風與喇叭");
  label(ui.people, ICONS.members, "通話中的人");
  ui.people.addEventListener("click", showPeople);
  label(ui.decline, ICONS.hangUp, "拒接");
  label(ui.answer, ICONS.answer, "接聽");
  ui.person.addEventListener("click", () => {
    if (call) host.openChat(call.state.peer);
  });
  ui.mute.addEventListener("click", () => {
    if (!call) return;
    call.audio.muted = !call.audio.muted;
    render();
  });
  ui.devices.addEventListener("click", () => {
    if (call) chooseDevices(call.audio);
  });
  ui.end.addEventListener("click", hangUp);
  ui.decline.addEventListener("click", hangUp);
  ui.answer.addEventListener("click", () => void answer());
  ui.quiet.addEventListener("click", () => {
    call?.audio.tone(null);
    ui.quiet.hidden = true;
  });
}
