// @mentions in the composer. Typing "@" in a group lists its members; the names chosen are sent
// as LINE mentions, which highlight them and notify them even when the group is muted.

import type { Mention } from "./api";

export interface MentionTarget {
  /** The member's mid; absent for @All. */
  mid?: string;
  all?: boolean;
  name: string;
  picture?: string;
  /** Grey text next to the name in the list. */
  detail?: string;
}

export interface MentionHost {
  /** Who can be mentioned in the open chat, or null where mentions do not apply. */
  targets(): MentionTarget[] | null;
  avatar(name: string, picture?: string): HTMLElement;
  /** Where the list goes: its left edge and its distance from the bottom of the pane. */
  anchor(): { left: number; bottom: number };
}

const MAX_SHOWN = 8;
/** LINE takes at most this many mentions in one message. */
const MAX_MENTIONS = 20;

export class MentionPicker {
  #input: HTMLTextAreaElement;
  #popup: HTMLElement;
  #host: MentionHost;
  #matches: MentionTarget[] = [];
  #index = 0;
  /** Where the "@" being completed sits in the text. */
  #at = -1;
  /** Who was picked under each name, so two members with the same name are told apart. */
  #picked = new Map<string, string>();

  constructor(input: HTMLTextAreaElement, popup: HTMLElement, host: MentionHost) {
    this.#input = input;
    this.#popup = popup;
    this.#host = host;
    // While a Chinese input method is composing, the text is not final yet.
    input.addEventListener("input", (e) => {
      if (!(e as InputEvent).isComposing) this.update();
    });
    input.addEventListener("compositionend", () => this.update());
    input.addEventListener("click", () => this.update());
    input.addEventListener("keyup", (e) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) this.update();
    });
    input.addEventListener("blur", () => this.close());
    // Clicking the list must not take the focus (and the caret) away from the text box.
    popup.addEventListener("mousedown", (e) => e.preventDefault());
  }

  get isOpen(): boolean {
    return !this.#popup.hidden;
  }

  close(): void {
    this.#popup.hidden = true;
    this.#matches = [];
  }

  /** Handles a key pressed in the composer; true when the list used it. */
  handleKey(e: KeyboardEvent): boolean {
    if (!this.isOpen || e.isComposing || e.keyCode === 229) return false;
    switch (e.key) {
      case "ArrowDown":
        this.#move(1);
        break;
      case "ArrowUp":
        this.#move(-1);
        break;
      case "Enter":
      case "Tab":
        this.#choose(this.#matches[this.#index]);
        break;
      case "Escape":
        this.close();
        break;
      default:
        return false;
    }
    e.preventDefault();
    return true;
  }

  /** Opens, filters or closes the list for the text just before the caret. */
  update(): void {
    const targets = this.#host.targets();
    const input = this.#input;
    const caret = input.selectionStart ?? 0;
    if (!targets?.length || caret !== input.selectionEnd) return this.close();
    // Everything typed since the last "@" on this line (names may have spaces in them).
    const typed = /@([^@\n]{0,24})$/.exec(input.value.slice(0, caret));
    if (!typed) return this.close();
    // A mention already finished with a space: the list stays shut, so Enter sends the message.
    if (targets.some((t) => typed[1].startsWith(`${t.name} `))) return this.close();
    const query = typed[1].toLowerCase();
    const starts = (t: MentionTarget) => t.name.toLowerCase().startsWith(query);
    const matches = targets
      .filter((t) => t.name.toLowerCase().includes(query))
      .sort((a, b) => Number(starts(b)) - Number(starts(a)));
    if (!matches.length) return this.close();
    this.#at = caret - typed[0].length;
    this.#matches = matches.slice(0, MAX_SHOWN);
    this.#index = 0;
    this.#render();
  }

  /** Puts a mention of `target` at the caret, as if it had been picked after typing "@". */
  insert(target: MentionTarget): void {
    const input = this.#input;
    input.focus();
    this.#at = input.selectionStart ?? input.value.length;
    this.#choose(target);
  }

  /**
   * The mentions in `text`: each "@" followed by the name of someone in the chat. Typing a name
   * by hand counts too, as in LINE.
   */
  mentionsIn(text: string): Mention[] {
    const targets = this.#host.targets();
    if (!targets?.length || !text.includes("@")) return [];
    // Longest names first, so "@王小明" is not read as "@王小".
    const byLength = targets.filter((t) => t.name).sort((a, b) => b.name.length - a.name.length);
    const out: Mention[] = [];
    for (let i = text.indexOf("@"); i >= 0 && out.length < MAX_MENTIONS; i = text.indexOf("@", i + 1)) {
      const target = byLength.find((t) => text.startsWith(t.name, i + 1));
      if (!target) continue;
      const end = i + 1 + target.name.length;
      if (target.all) {
        out.push({ start: i, end, all: true });
      } else {
        const picked = this.#picked.get(target.name);
        const mid = picked && targets.some((t) => t.mid === picked) ? picked : target.mid;
        out.push({ start: i, end, mid });
      }
      i = end - 1;
    }
    return out;
  }

  #choose(target: MentionTarget | undefined): void {
    if (!target) return;
    const input = this.#input;
    const caret = input.selectionStart ?? input.value.length;
    const text = `@${target.name} `;
    if (target.mid) this.#picked.set(target.name, target.mid);
    this.close();
    input.setSelectionRange(this.#at, caret);
    // insertText keeps Ctrl+Z working and fires the input event the composer listens to.
    if (!document.execCommand("insertText", false, text)) {
      input.setRangeText(text, this.#at, caret, "end");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  #move(delta: number): void {
    const count = this.#matches.length;
    if (!count) return;
    this.#index = (this.#index + delta + count) % count;
    this.#highlight();
  }

  #highlight(): void {
    [...this.#popup.children].forEach((child, i) => {
      child.classList.toggle("active", i === this.#index);
      child.setAttribute("aria-selected", String(i === this.#index));
      if (i === this.#index) child.scrollIntoView({ block: "nearest" });
    });
  }

  #render(): void {
    const options = this.#matches.map((target, i) => {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "mention-option";
      option.setAttribute("role", "option");
      const name = document.createElement("span");
      name.className = "mention-option-name";
      name.textContent = target.name;
      option.append(this.#host.avatar(target.name, target.picture), name);
      if (target.detail) {
        const detail = document.createElement("span");
        detail.className = "mention-option-detail";
        detail.textContent = target.detail;
        option.append(detail);
      }
      option.addEventListener("click", () => this.#choose(target));
      option.addEventListener("mousemove", () => {
        if (this.#index === i) return;
        this.#index = i;
        this.#highlight();
      });
      return option;
    });
    this.#popup.replaceChildren(...options);
    const { left, bottom } = this.#host.anchor();
    this.#popup.style.left = `${left}px`;
    this.#popup.style.bottom = `${bottom}px`;
    this.#popup.hidden = false;
    this.#highlight();
  }
}
