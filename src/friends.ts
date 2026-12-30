// The 好友 tab: every friend, group and official account, also those never written to.

import type { ChatSummary, Friend } from "./api";
import { avatar, el } from "./dom";

export interface FriendsHost {
  /** Opens the chat with a friend or a group. */
  open(id: string): void;
  profile(friend: Friend): void;
  activeChatId(): string | null;
  retry(): void;
}

export interface FriendsData {
  friends: Friend[] | null;
  groups: ChatSummary[] | null;
  error: string;
}

/** Official accounts are many and seldom looked for, so their section starts closed. */
const CLOSED_KEY = "closedFriendSections";
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "zh-TW", { numeric: true });

/** By the name shown, or by a friend's own name where this account has given them another. */
export const friendMatches = (friend: Friend, query: string): boolean =>
  friend.name.toLowerCase().includes(query) || !!friend.ownName?.toLowerCase().includes(query);

/** One row; `data-id` says whose. */
export function personRow(
  person: { id: string; name: string; picture?: string; detail?: string },
  active = false,
): HTMLLIElement {
  const item = el("li", "chat-item");
  item.classList.toggle("active", active);
  item.dataset.id = person.id;
  const top = el("div", "chat-top");
  top.append(el("span", "chat-name", person.name));
  const body = el("div", "chat-body");
  body.append(top);
  if (person.detail) body.append(el("div", "chat-last", person.detail));
  item.append(avatar(person.name, person.picture), body);
  return item;
}

export const friendRow = (friend: Friend, active = false): HTMLLIElement =>
  personRow(
    {
      id: friend.mid,
      name: friend.name,
      picture: friend.picture,
      detail: friend.status?.replace(/\s+/g, " ") || (friend.ownName ? `原本的名字：${friend.ownName}` : undefined),
    },
    active,
  );

export class FriendList {
  #list: HTMLElement;
  #status: HTMLElement;
  #host: FriendsHost;
  #data: FriendsData = { friends: null, groups: null, error: "" };
  #query = "";
  #closed: Set<string>;

  constructor(list: HTMLElement, status: HTMLElement, host: FriendsHost) {
    this.#list = list;
    this.#status = status;
    this.#host = host;
    this.#closed = new Set((localStorage.getItem(CLOSED_KEY) ?? "official").split(",").filter(Boolean));
    list.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      const section = target.closest<HTMLElement>(".friend-section")?.dataset.section;
      if (section) return this.#toggle(section);
      const id = target.closest<HTMLElement>(".chat-item")?.dataset.id;
      if (!id) return;
      const friend = target.closest(".avatar") && this.#data.friends?.find((f) => f.mid === id);
      if (friend) host.profile(friend);
      else host.open(id);
    });
  }

  show(data: FriendsData, filter: string): void {
    this.#data = data;
    this.#query = filter.trim().toLowerCase();
    this.render();
  }

  /** Marks the open chat without drawing everything again. */
  mark(): void {
    const active = this.#host.activeChatId();
    for (const item of this.#list.querySelectorAll<HTMLElement>(".chat-item")) {
      item.classList.toggle("active", item.dataset.id === active);
    }
  }

  #toggle(section: string): void {
    if (this.#query) return; // while searching, everything found is shown
    if (!this.#closed.delete(section)) this.#closed.add(section);
    localStorage.setItem(CLOSED_KEY, [...this.#closed].join(","));
    this.render();
    this.#list.querySelector<HTMLElement>(`[data-section="${section}"] button`)?.focus();
  }

  render(): void {
    const { friends, groups, error } = this.#data;
    const query = this.#query;
    const active = this.#host.activeChatId();
    const people = (friends ?? []).filter((f) => !query || friendMatches(f, query)).sort(byName);
    const found = (groups ?? []).filter((g) => !query || g.name.toLowerCase().includes(query)).sort(byName);
    const row = (f: Friend) => friendRow(f, f.mid === active);
    const sections: [string, string, () => HTMLElement[], number][] = [];
    const add = <T>(key: string, label: string, items: T[], draw: (item: T) => HTMLElement) => {
      if (items.length) sections.push([key, label, () => items.map(draw), items.length]);
    };
    add("favorite", "最愛", people.filter((f) => f.favorite && !f.official), row);
    add("friends", "好友", people.filter((f) => !f.official), row);
    add("groups", "群組", found, (g) => personRow(g, g.id === active));
    add("official", "官方帳號", people.filter((f) => f.official), row);

    const top = this.#list.scrollTop;
    const parts: HTMLElement[] = [];
    for (const [key, label, rows, count] of sections) {
      const open = !!query || !this.#closed.has(key);
      const head = el("li", "friend-section");
      head.dataset.section = key;
      const button = el("button", undefined, `${open ? "▾" : "▸"} ${label} ${count}`);
      button.type = "button";
      button.setAttribute("aria-expanded", String(open));
      head.append(button);
      parts.push(head);
      if (open) parts.push(...rows());
    }
    this.#list.replaceChildren(...parts);
    this.#list.scrollTop = top;

    this.#status.replaceChildren();
    if (error) {
      const again = el("button", "small-btn", "再試一次");
      again.type = "button";
      again.addEventListener("click", () => this.#host.retry());
      this.#status.append(`無法載入好友：${error} `, again);
    } else if (!friends) this.#status.textContent = "載入好友…";
    else if (!sections.length) this.#status.textContent = query ? "找不到符合的好友或群組" : "還沒有好友";
  }
}
