// The notice above a group's messages while a call is going on there, with a button to join it.
import { type GroupCall, request } from "./api";
import { callPeer } from "./call";
import { byId, icon } from "./dom";

/** A call that starts is announced with a message, but not that people join or leave. */
const ASK_MS = 15_000;

const ui = {
  box: byId("group-call"),
  text: byId("group-call-text"),
  join: byId<HTMLButtonElement>("group-call-join"),
};

/** The group whose messages are on screen, and what is known about its call. */
let watched: string | null = null;
let known: GroupCall | null = null;
/** Counts the questions to LINE: only the answer to the last one matters. */
let questions = 0;
let timer: number | undefined;

/** The call that is going on in the group on screen, whether or not this account is in it. */
export function runningCall(chatId: string): GroupCall | null {
  return chatId === watched && known?.online ? known : null;
}

function render(): void {
  // During a call, the bar at the top says everything.
  ui.box.hidden = !known?.online || watched === callPeer();
  if (ui.box.hidden || !known) return;
  const { video, members } = known;
  const names = members.slice(0, 2).flatMap(({ name }) => name ?? []).join("、");
  const people = members.length > 2 && names ? `${names}等 ${members.length} 人` : names || `${members.length} 人`;
  const title = `${video ? "視訊" : "語音"}通話進行中${members.length ? `．${people}` : ""}`;
  ui.text.replaceChildren(icon("phone"), video ? `${title}（這裡還不能加入視訊，請用手機）` : title);
  ui.join.hidden = video;
}

async function ask(): Promise<void> {
  clearTimeout(timer);
  const chatId = watched;
  if (!chatId) return;
  const question = ++questions;
  try {
    // Nobody is looking at a window that is minimised.
    if (!document.hidden) {
      const answer = await request<GroupCall>("call.group", { chatId });
      if (question !== questions) return;
      known = answer;
      render();
    }
  } catch (e) {
    console.warn("asking about the group's call failed", e);
  }
  if (question === questions && known?.online) timer = window.setTimeout(ask, ASK_MS);
}

/** Follows the call of the group on screen; null when there is none. */
export function watchGroupCall(chatId: string | null): void {
  watched = chatId;
  known = null;
  questions++;
  render();
  void ask();
}

/** Something about the call has changed, but LINE's answers may lag behind a little. */
export function refreshGroupCall(): void {
  render();
  clearTimeout(timer);
  if (watched) timer = window.setTimeout(ask, 1_500);
}

export function initGroupCall(join: (chatId: string) => void): void {
  ui.join.addEventListener("click", () => {
    if (watched) join(watched);
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void ask();
  });
}
