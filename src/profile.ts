// The card with somebody's profile that opens when their picture is clicked, as on the phone.
import { confirm } from "@tauri-apps/plugin-dialog";
import { type PersonProfile, request } from "./api";
import { closeDialogs, openDialog } from "./dialog";
import { avatar, el, errText, icon, type ICONS } from "./dom";
import { showPictures } from "./media";

export interface ProfileHost {
  /** Opens the chat with a friend, also when it is not in the list. */
  openChat(person: PersonProfile): void;
  call(mid: string): void;
  /** Somebody has become a friend. */
  added(): void;
  /** Puts an @mention of this person into the message being written. */
  mention(person: { mid: string; name: string; picture?: string }): void;
  /** Draws text with LINE emoji and links. */
  drawText(parent: HTMLElement, text: Pick<PersonProfile, "emojis"> & { text: string }): void;
  toast(text: string): void;
}

export interface KnownPerson {
  mid: string;
  name: string;
  picture?: string;
  /** The group this person was clicked in. */
  groupId?: string;
}

let host: ProfileHost;
export const initProfiles = (value: ProfileHost) => void (host = value);

function action(name: keyof typeof ICONS, label: string, onClick: () => void): HTMLButtonElement {
  const button = el("button", "profile-action");
  button.type = "button";
  button.append(icon(name), el("span", undefined, label));
  button.addEventListener("click", onClick);
  return button;
}

export function openProfile(known: KnownPerson): void {
  const { dialog } = openDialog(known.name, "關閉", () => {});
  dialog.classList.add("profile");
  const cover = el("div", "profile-cover");
  const picture = el("button", "profile-picture");
  picture.type = "button";
  picture.disabled = true;
  const name = el("div", "profile-name", known.name);
  const own = el("div", "profile-own");
  const status = el("div", "profile-status", "載入中…");
  const actions = el("div", "profile-actions");
  picture.append(avatar(known.name, known.picture));
  dialog.append(cover, picture, name, own, status, actions);

  // To the chat, past the notes or the list this was opened from.
  const leave = (then: () => void) => () => {
    closeDialogs();
    then();
  };

  const add = async (button: HTMLButtonElement) => {
    const sure = await confirm(`要把「${name.textContent}」加入好友嗎？對方可能會收到通知。`, {
      title: "加入好友",
      okLabel: "加入好友",
      cancelLabel: "取消",
    }).catch(() => false);
    if (!sure) return;
    button.disabled = true;
    try {
      await request("people.add", { mid: known.mid, chatId: known.groupId });
      host.toast(`已把「${name.textContent}」加入好友`);
      host.added();
      await load();
    } catch (e) {
      button.disabled = false;
      host.toast(`沒辦法加入好友：${errText(e)}`);
    }
  };

  const show = (person: PersonProfile) => {
    if (person.cover) {
      const img = el("img");
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      img.src = person.cover;
      img.addEventListener("error", () => img.remove());
      cover.replaceChildren(img);
    }
    picture.replaceChildren(avatar(person.name, person.picture));
    const { fullPicture } = person;
    if (fullPicture) {
      picture.disabled = false;
      picture.title = "看大圖";
      picture.onclick = () =>
        showPictures([{ title: person.name, kind: "image", load: () => Promise.resolve(fullPicture) }], 0);
    }
    name.textContent = person.name;
    own.textContent = person.ownName ? `原本的名字：${person.ownName}` : "";
    status.replaceChildren();
    if (person.status) host.drawText(status, { text: person.status, emojis: person.emojis });
    const kind = person.community ?? (person.blocked ? "已封鎖" : person.official ? "官方帳號" : !person.friend && !person.me ? "還不是好友" : "");
    if (kind) own.textContent = [own.textContent, kind].filter(Boolean).join("．");

    actions.replaceChildren();
    if (person.me) return;
    if (person.friend) {
      actions.append(action("chat", "聊天", leave(() => host.openChat(person))));
      if (!person.official && !person.blocked) {
        actions.append(action("phone", "語音通話", leave(() => host.call(person.mid))));
      }
    } else if (known.groupId && !person.blocked && !person.community) {
      const button = action("contact", "加入好友", () => void add(button));
      actions.append(button);
    }
    if (known.groupId) {
      actions.append(action("mention", "提及", leave(() => host.mention({ ...known, name: known.name }))));
    }
  };

  const load = async () => {
    try {
      const person = await request<PersonProfile>("people.profile", { mid: known.mid });
      if (dialog.isConnected) show(person);
    } catch (e) {
      status.textContent = `無法載入個人檔案：${errText(e)}`;
    }
  };
  void load();
}
