// The notes (記事本) of a chat: reading them, liking, commenting, writing new ones.
import { confirm, open } from "@tauri-apps/plugin-dialog";
import { type EmojiItem, type NoteComment, type NoteCursor, type NoteItem, type NoteMedia, request } from "./api";
import { openDialog } from "./dialog";
import { avatar, el, errText, icon } from "./dom";
import { type Picture, showPictures } from "./media";

export interface NotesHost {
  me(): string | undefined;
  openProfile(person: { mid: string; name: string; picture?: string; groupId?: string }): void;
  drawText(parent: HTMLElement, text: { text: string; emojis?: EmojiItem[] }): void;
  toast(text: string): void;
}

let host: NotesHost;
export const initNotes = (value: NotesHost) => void (host = value);

const timeFmt = new Intl.DateTimeFormat("zh-TW", {
  year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
});

function button(label: string, onClick: () => void, className?: string): HTMLButtonElement {
  const node = el("button", className, label);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

function remoteImage(url: string, fallback?: string): HTMLImageElement {
  const img = el("img");
  img.alt = "";
  img.loading = "lazy";
  img.referrerPolicy = "no-referrer";
  img.src = url;
  if (fallback) img.addEventListener("error", () => (img.src = fallback), { once: true });
  return img;
}

function mediaGrid(media: NoteMedia[], title: string): HTMLElement {
  const grid = el("div", media.length === 1 ? "note-media single" : "note-media");
  const pictures = media.map(({ kind, url }): Picture => ({ title, kind, load: () => Promise.resolve(url) }));
  media.forEach(({ kind, url, preview }, index) => {
    const tile = button("", () => showPictures(pictures, index), "tile");
    tile.setAttribute("aria-label", kind === "video" ? "影片" : "圖片");
    if (kind === "video") tile.append(icon("play", "play-icon"));
    else tile.append(remoteImage(preview, url));
    grid.append(tile);
  });
  return grid;
}

function stickerRow(urls: string[]): HTMLElement {
  const row = el("div", "note-stickers");
  row.append(...urls.map((url) => remoteImage(url)));
  return row;
}

export function openNotes(chatId: string, chatName: string): void {
  const groupId = chatId.startsWith("u") ? undefined : chatId;
  let draft = "";
  const { dialog } = openDialog(`記事本．${chatName}`, "關閉", () => {});
  dialog.classList.add("wide");
  const bar = el("div", "panel-bar");
  const body = el("div", "panel-body");
  dialog.append(bar, body);

  function authorRow({ author, createdTime }: Pick<NoteItem, "author" | "createdTime">, small = false): HTMLElement {
    const row = el("div", "note-author");
    const picture = button("", () => host.openProfile({ ...author, groupId }), "avatar-btn");
    picture.title = `${author.name}的個人檔案`;
    picture.append(avatar(author.name, author.picture, "small"));
    // LINE leaves out the id of someone whose account is gone.
    picture.disabled = !author.mid;
    const names = el("div", small ? "note-names small" : "note-names");
    names.append(el("span", "note-name", author.name), el("span", "note-time", timeFmt.format(createdTime)));
    row.append(picture, names);
    return row;
  }

  function commentRow(comment: NoteComment): HTMLElement {
    const row = el("div", "note-comment");
    row.append(authorRow(comment, true));
    const text = el("div", "note-text");
    if (comment.text) host.drawText(text, { text: comment.text });
    if (comment.stickers.length) text.append(stickerRow(comment.stickers));
    if (comment.media.length) text.append(mediaGrid(comment.media, comment.author.name));
    row.append(text);
    return row;
  }

  function commentsOf(note: NoteItem, counter: HTMLElement): HTMLElement {
    const box = el("div", "note-comments");
    const rows = el("div");
    const form = el("form", "note-reply");
    const input = el("input");
    input.placeholder = "留言…";
    input.maxLength = 1000;
    const send = el("button", "primary", "送出");
    send.type = "submit";
    form.append(input, send);
    box.append(rows, form);
    const load = async () => {
      rows.replaceChildren(el("div", "dialog-hint", "載入留言…"));
      try {
        const all: NoteComment[] = [];
        let cursor: string | undefined;
        do {
          const page = await request<{ comments: NoteComment[]; next?: string }>("notes.comments", { chatId, noteId: note.id, cursor });
          const known = new Set(all.map(({ id }) => id));
          const fresh = page.comments.filter(({ id }) => !known.has(id));
          all.push(...fresh);
          // A page that adds nothing is the end, whatever LINE says.
          cursor = fresh.length ? page.next : undefined;
        } while (cursor && all.length < 500);
        all.sort((a, b) => a.createdTime - b.createdTime);
        rows.replaceChildren(...all.map(commentRow));
      } catch (e) {
        rows.replaceChildren(el("div", "dialog-hint", `無法載入留言：${errText(e)}`));
      }
    };
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text || send.disabled) return;
      send.disabled = true;
      try {
        await request("notes.comment", { chatId, noteId: note.id, text });
        input.value = "";
        counter.textContent = `留言 ${++note.comments}`;
        await load();
      } catch (e) {
        host.toast(`無法留言：${errText(e)}`);
      }
      send.disabled = false;
    });
    void load();
    return box;
  }

  function noteCard(note: NoteItem): HTMLElement {
    const card = el("article", "note");
    const head = authorRow(note);
    card.append(head);
    if (note.isMine) {
      head.append(button("刪除", async () => {
        const sure = await confirm("要刪除這則記事本嗎？聊天裡的每個人都會看不到，而且不能復原。", {
          title: "刪除記事本", kind: "warning", okLabel: "刪除", cancelLabel: "取消",
        }).catch(() => false);
        if (!sure) return;
        try {
          await request("notes.delete", { chatId, noteId: note.id });
          card.remove();
          host.toast("已刪除記事本");
        } catch (e) {
          host.toast(`無法刪除：${errText(e)}`);
        }
      }, "small-btn"));
    }
    if (note.text) {
      const text = el("div", "note-text");
      host.drawText(text, note);
      card.append(text);
    }
    if (note.location) card.append(el("div", "dialog-hint", `📍 ${note.location}`));
    if (note.stickers.length) card.append(stickerRow(note.stickers));
    if (note.media.length) card.append(mediaGrid(note.media, note.author.name));

    const foot = el("div", "note-foot");
    const like = button("", () => void toggleLike(), "note-like");
    const drawLike = () => {
      like.textContent = `👍 ${note.likes || "讚"}`;
      like.setAttribute("aria-pressed", String(note.liked));
    };
    const toggleLike = async () => {
      like.disabled = true;
      try {
        await request("notes.like", { chatId, noteId: note.id, on: !note.liked });
        note.liked = !note.liked;
        note.likes = Math.max(0, note.likes + (note.liked ? 1 : -1));
        drawLike();
      } catch (e) {
        host.toast(`沒有成功：${errText(e)}`);
      }
      like.disabled = false;
    };
    drawLike();
    let comments: HTMLElement | null = null;
    const talk = button(note.comments ? `留言 ${note.comments}` : "留言", () => {
      if (comments) {
        comments.remove();
        comments = null;
      } else {
        card.append(comments = commentsOf(note, talk));
      }
    }, "note-like");
    foot.append(like, talk);
    card.append(foot);
    return card;
  }

  function showList(): void {
    bar.replaceChildren(button("新增記事本", showEditor, "primary"));
    const rows = el("div", "note-list");
    const more = button("載入中…", () => void next(), "load-older");
    body.replaceChildren(rows, more);
    let before: NoteCursor | undefined;
    const next = async () => {
      more.disabled = true;
      more.textContent = "載入中…";
      try {
        const page = await request<{ notes: NoteItem[]; next?: NoteCursor }>("notes.list", { chatId, before });
        rows.append(...page.notes.map(noteCard));
        before = page.next;
        more.hidden = !before;
        more.textContent = "載入更多";
        if (!rows.childElementCount) rows.append(el("div", "dialog-empty", "這個聊天還沒有記事本"));
      } catch (e) {
        more.textContent = `無法載入，點一下重試（${errText(e)}）`;
      }
      more.disabled = false;
    };
    void next();
  }

  function showEditor(): void {
    const paths: string[] = [];
    const text = el("textarea", "note-editor");
    text.placeholder = "寫點什麼…（聊天裡的每個人都看得到）";
    text.maxLength = 10_000;
    text.value = draft;
    text.addEventListener("input", () => (draft = text.value));
    const files = el("div", "note-files");
    const drawFiles = () =>
      files.replaceChildren(...paths.map((path, index) =>
        button(`${path.split(/[\\/]/).pop()} ✕`, () => {
          paths.splice(index, 1);
          drawFiles();
        }, "small-btn")
      ));
    const pick = button("加圖片", async () => {
      const picked = await open({ multiple: true, title: "選擇圖片", filters: [{ name: "圖片", extensions: ["jpg", "jpeg", "png", "gif"] }] });
      if (!picked) return;
      paths.push(...picked.filter((path) => !paths.includes(path)));
      drawFiles();
    });
    const publish = button("發佈", async () => {
      if (!text.value.trim() && !paths.length) return text.focus();
      publish.disabled = back.disabled = true;
      publish.textContent = "發佈中…";
      try {
        await request("notes.create", { chatId, text: text.value, paths });
        draft = "";
        host.toast("已新增記事本");
        if (dialog.isConnected) showList();
      } catch (e) {
        host.toast(`無法新增記事本：${errText(e)}`);
        publish.disabled = back.disabled = false;
        publish.textContent = "發佈";
      }
    }, "primary");
    const back = button("← 返回", showList);
    bar.replaceChildren(back, el("span", "panel-title", "新增記事本"), pick, publish);
    body.replaceChildren(text, files);
    text.focus();
  }

  showList();
}
