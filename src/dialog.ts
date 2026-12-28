// Dialogs: the frame they share, and one with a filter box over a list of chats or people, for
// forwarding, members, and who has read a message.
import { el } from "./dom";

/** What closes each open dialog, the front one last. */
const opened: (() => void)[] = [];

export function closeDialogs(): void {
  for (const close of [...opened].reverse()) close();
}

/** Opens an empty dialog. Its button, Esc and a click beside it close it. */
export function openDialog(title: string, closeLabel: string, onClose: () => void) {
  const backdrop = el("div", "dialog-backdrop");
  const dialog = el("div", "dialog");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-label", title);
  const head = el("div", "dialog-head");
  const button = el("button", undefined, closeLabel);
  button.type = "button";
  head.append(el("span", undefined, title), button);
  dialog.append(head);

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    // Only the front one closes; a picture on top of it goes first.
    if (opened.at(-1) !== close) return;
    if (document.querySelector(".viewer:not([hidden])")) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  const close = () => {
    if (!opened.includes(close)) return;
    // One key press must not close the dialog behind this one as well.
    setTimeout(() => opened.splice(opened.indexOf(close), 1));
    window.removeEventListener("keydown", onKey, true);
    backdrop.remove();
    onClose();
  };
  button.addEventListener("click", close);
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  window.addEventListener("keydown", onKey, true);
  backdrop.append(dialog);
  document.body.append(backdrop);
  opened.push(close);
  return { dialog, close };
}

export interface ListDialogOptions<T> {
  title: string;
  /** Placeholder of the filter box. */
  placeholder: string;
  /** Shown when nothing matches the filter, or the list is empty. */
  empty: string;
  name: (item: T) => string;
  picture?: (item: T) => string | undefined;
  /** Grey text at the end of a row, such as 「你」. */
  detail?: (item: T) => string | undefined;
  /** Draws a picture the same way as the rest of the app. */
  avatar: (name: string, picture?: string) => HTMLElement;
  /** Whether clicking a row picks it. Without this the list is only for reading. */
  pickable?: (item: T) => boolean;
  /** A line under the title, such as what clicking does. */
  hint?: string;
  /** A line under the list. */
  footer?: string;
  /** The close button's label; 取消 by default. */
  closeLabel?: string;
}

/** Shows the dialog and resolves to the row picked, or null when it is closed. */
export function pickFromList<T>(items: T[], options: ListDialogOptions<T>): Promise<T | null> {
  return new Promise((resolve) => {
    const { dialog, close } = openDialog(options.title, options.closeLabel ?? "取消", () => resolve(null));
    if (options.hint) dialog.append(el("div", "dialog-hint", options.hint));

    const filter = el("input");
    filter.type = "search";
    filter.placeholder = options.placeholder;
    filter.autocomplete = "off";
    const list = el("ul", "dialog-list");

    const row = (item: T): HTMLElement => {
      const name = options.name(item);
      const canPick = options.pickable ? options.pickable(item) : true;
      const body = el(canPick ? "button" : "div", canPick ? undefined : "dialog-row");
      if (body instanceof HTMLButtonElement) {
        body.type = "button";
        body.addEventListener("click", () => {
          resolve(item);
          close();
        });
      }
      body.append(options.avatar(name, options.picture?.(item)), el("span", "dialog-name", name));
      const detail = options.detail?.(item);
      if (detail) body.append(el("span", "dialog-detail", detail));
      const li = el("li");
      li.append(body);
      return li;
    };

    const render = () => {
      const query = filter.value.trim().toLowerCase();
      const shown = items.filter((item) => !query || options.name(item).toLowerCase().includes(query));
      list.replaceChildren(...shown.map(row));
      if (!shown.length) list.append(el("li", "dialog-empty", options.empty));
    };

    filter.addEventListener("input", render);
    dialog.append(filter, list);
    if (options.footer) dialog.append(el("div", "dialog-foot", options.footer));
    render();
    filter.focus();
  });
}
