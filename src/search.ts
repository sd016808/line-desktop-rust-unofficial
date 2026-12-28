// Searching the open chat's messages. LINE cannot search Letter Sealing messages on its servers
// (they are encrypted), so like the official apps this searches what this computer has loaded,
// and loads older messages on request to search further back.

import type { MessageItem } from "./api";

export interface SearchUi {
  bar: HTMLElement;
  input: HTMLInputElement;
  count: HTMLElement;
  prev: HTMLButtonElement;
  next: HTMLButtonElement;
  more: HTMLButtonElement;
  close: HTMLButtonElement;
}

export interface SearchHost {
  activeChatId(): string | null;
  /** The chat's messages, oldest first, without ones deleted on this computer. */
  messages(chatId: string): MessageItem[];
  hasOlder(chatId: string): boolean;
  /** Loads one older page; resolves to how many messages it added. */
  loadOlder(chatId: string): Promise<number>;
  render(): void;
  scrollTo(messageId: string): void;
  toast(text: string): void;
}

/** Pages fetched per 「往前搜尋」, so a search cannot flood LINE with history requests. */
const PAGES_PER_STEP = 10;
const PAGE_DELAY_MS = 300;

/** The text of a message that search looks at. */
function searchable(message: MessageItem): string {
  if (message.unsent || message.decryptFailed) return "";
  if (message.contentType === "NONE") return message.text;
  const parts = [message.media?.name, message.location?.title, message.location?.address, message.contact?.name];
  return parts.filter(Boolean).join("\n");
}

/** Wraps each occurrence of `needle` (lower case) in the text under `root` with <mark>. */
function markText(root: HTMLElement, needle: string, current: boolean): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    if (node.parentElement?.closest("mark, .msg-meta, .msg-sender, .reply-quote")) continue;
    const text = node.data;
    const lower = text.toLowerCase();
    let at = lower.indexOf(needle);
    if (at < 0) continue;
    const frag = document.createDocumentFragment();
    let from = 0;
    while (at >= 0) {
      if (at > from) frag.append(text.slice(from, at));
      const mark = document.createElement("mark");
      mark.className = current ? "hit current" : "hit";
      mark.textContent = text.slice(at, at + needle.length);
      frag.append(mark);
      from = at + needle.length;
      at = lower.indexOf(needle, from);
    }
    if (from < text.length) frag.append(text.slice(from));
    node.replaceWith(frag);
  }
}

export class ChatSearch {
  #ui: SearchUi;
  #host: SearchHost;
  #needle = "";
  /** Matching message ids, oldest first. */
  #results: string[] = [];
  #index = -1;
  #busy = false;
  #timer: number | undefined;

  constructor(ui: SearchUi, host: SearchHost) {
    this.#ui = ui;
    this.#host = host;
    ui.input.addEventListener("input", () => {
      clearTimeout(this.#timer);
      this.#timer = window.setTimeout(() => this.#run(), 200);
    });
    ui.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        void this.step(e.shiftKey ? 1 : -1);
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.close();
      }
    });
    ui.prev.addEventListener("click", () => void this.step(-1));
    ui.next.addEventListener("click", () => void this.step(1));
    ui.more.addEventListener("click", () => void this.#searchOlder(false));
    ui.close.addEventListener("click", () => this.close());
  }

  get isOpen(): boolean {
    return !this.#ui.bar.hidden;
  }

  open(): void {
    this.#ui.bar.hidden = false;
    this.#ui.input.focus();
    this.#ui.input.select();
    this.#updateCount();
  }

  close(): void {
    if (this.#ui.bar.hidden) return;
    clearTimeout(this.#timer);
    this.#ui.bar.hidden = true;
    this.#ui.input.value = "";
    const hadResults = !!this.#needle;
    this.#needle = "";
    this.#results = [];
    this.#index = -1;
    if (hadResults) this.#host.render();
  }

  /** Re-collects matches after messages were added or removed, keeping the current one. */
  refresh(): void {
    if (!this.#needle) return;
    const current = this.#results[this.#index];
    this.#collect();
    const kept = current ? this.#results.indexOf(current) : -1;
    this.#index = kept >= 0 ? kept : this.#results.length - 1;
    this.#updateCount();
  }

  /** Marks the matches inside freshly drawn message rows under `root`. */
  highlight(root: HTMLElement): void {
    if (!this.#needle || !this.#results.length) return;
    const current = this.#results[this.#index];
    const wanted = new Set(this.#results);
    const rows = root.matches(".msg[data-id]")
      ? [root]
      : [...root.querySelectorAll<HTMLElement>(".msg[data-id]")];
    for (const row of rows) {
      const id = row.dataset.id ?? "";
      if (!wanted.has(id)) continue;
      row.classList.toggle("search-current", id === current);
      for (const part of row.querySelectorAll<HTMLElement>(".bubble, .file-name, .location-card, .contact-card, .flex-card")) {
        markText(part, this.#needle, id === current);
      }
    }
  }

  /** Moves to the previous (-1, older) or next (+1, newer) match. */
  async step(direction: -1 | 1): Promise<void> {
    if (!this.#needle || this.#busy) return;
    if (direction < 0 && this.#index <= 0) {
      // Past the oldest loaded match: look further back.
      await this.#searchOlder(true);
      return;
    }
    if (direction > 0 && this.#index >= this.#results.length - 1) {
      this.#host.toast("已經是最新的結果");
      return;
    }
    this.#index += direction;
    this.#show();
  }

  #collect(): void {
    const chatId = this.#host.activeChatId();
    this.#results = chatId
      ? this.#host.messages(chatId)
        .filter((m) => searchable(m).toLowerCase().includes(this.#needle))
        .map((m) => m.id)
      : [];
  }

  #run(): void {
    this.#needle = this.#ui.input.value.trim().toLowerCase();
    this.#collect();
    this.#index = this.#results.length - 1; // start from the newest match
    this.#host.render();
    if (this.#index >= 0) this.#host.scrollTo(this.#results[this.#index]);
    this.#updateCount();
  }

  #show(): void {
    this.#host.render();
    this.#host.scrollTo(this.#results[this.#index]);
    this.#updateCount();
  }

  /**
   * Loads older pages until an older match turns up (`untilFound`) or the step's page budget runs
   * out, then shows the newest of the newly found older matches.
   */
  async #searchOlder(untilFound: boolean): Promise<void> {
    const chatId = this.#host.activeChatId();
    if (!chatId || this.#busy) return;
    if (!this.#host.hasOlder(chatId)) {
      this.#host.toast(this.#results.length ? "已經是最早的結果" : "整個聊天都找過了，沒有符合的訊息");
      return;
    }
    this.#busy = true;
    this.#updateCount("搜尋更早的訊息…");
    const before = new Set(this.#results);
    let pages = 0;
    try {
      while (pages < PAGES_PER_STEP && this.#host.hasOlder(chatId) && this.#host.activeChatId() === chatId) {
        if (pages > 0) await new Promise((r) => setTimeout(r, PAGE_DELAY_MS));
        const added = await this.#host.loadOlder(chatId);
        pages++;
        if (!added) break;
        if (!this.#needle) continue;
        this.#collect();
        if (untilFound && this.#results.some((id) => !before.has(id))) break;
      }
    } catch (e) {
      this.#host.toast(`無法載入更早的訊息：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.#busy = false;
    }
    if (this.#host.activeChatId() !== chatId || !this.#needle) {
      this.#updateCount();
      return;
    }
    this.#collect();
    const found = this.#results.filter((id) => !before.has(id));
    if (found.length) {
      this.#index = this.#results.indexOf(found[found.length - 1]);
      this.#show();
    } else {
      this.#host.render();
      this.#updateCount();
      this.#host.toast(
        this.#host.hasOlder(chatId)
          ? `往前找了 ${pages} 頁還沒有找到，可以再按一次「往前搜尋」`
          : this.#results.length
          ? "已經是最早的結果"
          : "整個聊天都找過了，沒有符合的訊息",
      );
    }
  }

  #updateCount(status?: string): void {
    const chatId = this.#host.activeChatId();
    const more = !!chatId && this.#host.hasOlder(chatId);
    this.#ui.more.hidden = !more || !this.#needle;
    this.#ui.prev.disabled = this.#busy || !this.#needle;
    this.#ui.next.disabled = this.#busy || this.#index >= this.#results.length - 1;
    if (status) {
      this.#ui.count.textContent = status;
    } else if (!this.#needle) {
      this.#ui.count.textContent = "";
    } else if (!this.#results.length) {
      this.#ui.count.textContent = more ? "已載入的訊息裡沒有" : "沒有符合的訊息";
    } else {
      this.#ui.count.textContent = `${this.#index + 1} / ${this.#results.length}${more ? "+" : ""}`;
    }
  }
}
