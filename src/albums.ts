// The albums of a chat: a grid of albums, the pictures of one, and saving them.
import { convertFileSrc } from "@tauri-apps/api/core";
import { open as pickFolder, save } from "@tauri-apps/plugin-dialog";
import { type AlbumItem, type AlbumPhoto, type MediaFile, request } from "./api";
import { openDialog } from "./dialog";
import { el, errText, icon } from "./dom";
import { limited, type Picture, showPictures } from "./media";

export interface AlbumsHost {
  memberName(chatId: string, mid: string): string;
  toast(text: string): void;
}

let host: AlbumsHost;
export const initAlbums = (value: AlbumsHost) => void (host = value);

const dateFmt = new Intl.DateTimeFormat("zh-TW", { year: "numeric", month: "numeric", day: "numeric" });
/** Tiles are drawn this large: LINE only has the full pictures, and hundreds of those fill the memory. */
const TILE_PX = 300;

type Place = { chatId: string; albumId: string };
type Item = Pick<AlbumPhoto, "objectId" | "shelf" | "video">;

const paramsOf = ({ chatId, albumId }: Place, { objectId, shelf, video }: Item) => ({ chatId, albumId, objectId, shelf, video });

async function download(place: Place, item: Item): Promise<string> {
  const file = await request<MediaFile>("albums.file", paramsOf(place, item));
  return convertFileSrc(file.path);
}

async function drawTile(tile: HTMLElement, place: Place, item: Item): Promise<void> {
  try {
    const url = await limited(async () => (tile.isConnected ? await download(place, item) : null));
    if (!url) return;
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = el("canvas");
    canvas.width = canvas.height = TILE_PX;
    const scale = TILE_PX / Math.min(img.naturalWidth, img.naturalHeight);
    const [w, h] = [img.naturalWidth * scale, img.naturalHeight * scale];
    canvas.getContext("2d")?.drawImage(img, (TILE_PX - w) / 2, (TILE_PX - h) / 2, w, h);
    tile.prepend(canvas);
  } catch (e) {
    tile.classList.add("failed");
    tile.title = `無法載入：${errText(e)}`;
  }
}

function fileName(album: AlbumItem, photo: AlbumPhoto, index: number): string {
  const title = album.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 60).replace(/\.+$/, "") || "相簿";
  return `${title}-${String(index + 1).padStart(3, "0")}.${photo.video ? "mp4" : "jpg"}`;
}

export function openAlbums(chatId: string, chatName: string): void {
  let closed = false;
  const { dialog } = openDialog(`相簿．${chatName}`, "關閉", () => {
    closed = true;
    observer.disconnect();
  });
  dialog.classList.add("wide");
  const bar = el("div", "panel-bar");
  const body = el("div", "panel-body");
  dialog.append(bar, body);

  // Pictures load when they come into view.
  const waiting = new WeakMap<Element, () => void>();
  const observer = new IntersectionObserver((entries) => {
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting) continue;
      observer.unobserve(target);
      waiting.get(target)?.();
    }
  }, { root: body, rootMargin: "200px 0px" });
  /** Counts the screens shown: an answer for one that is gone is dropped. */
  let screen = 0;

  function lazyTile(tile: HTMLElement, place: Place, item: Item | undefined): void {
    if (!item || item.video) return;
    waiting.set(tile, () => void drawTile(tile, place, item));
    observer.observe(tile);
  }

  /** Fills a grid page by page. `add` draws a page and returns where the next one starts. */
  function paged(grid: HTMLElement, empty: string, add: (cursor?: string) => Promise<string | undefined>): void {
    const mine = screen;
    const more = el("button", "load-older", "載入中…");
    more.type = "button";
    body.replaceChildren(grid, more);
    let cursor: string | undefined;
    const next = async () => {
      more.disabled = true;
      more.textContent = "載入中…";
      try {
        cursor = await add(cursor);
        if (closed || mine !== screen) return;
        more.hidden = !cursor;
        if (!cursor && !grid.childElementCount) body.replaceChildren(el("div", "dialog-empty", empty));
        more.textContent = "載入更多";
      } catch (e) {
        more.textContent = `無法載入，點一下重試（${errText(e)}）`;
      }
      more.disabled = false;
    };
    more.addEventListener("click", () => void next());
    void next();
  }

  function showAlbums(): void {
    const mine = ++screen;
    bar.replaceChildren(el("span", "dialog-hint", "新增相簿請用手機，這裡可以看和下載"));
    const grid = el("div", "album-grid");
    paged(grid, "這個聊天還沒有相簿", async (cursor) => {
      const { albums, next } = await request<{ albums: AlbumItem[]; next?: string }>("albums.list", { chatId, cursor });
      if (mine !== screen) return;
      for (const album of albums) {
        const card = el("button", "album-card");
        card.type = "button";
        const cover = el("span", "tile");
        card.append(cover, el("span", "album-title", album.title), el("span", "album-detail", `${album.count} 張．${dateFmt.format(album.createdTime)}`));
        card.addEventListener("click", () => showAlbum(album));
        grid.append(card);
        lazyTile(cover, { chatId, albumId: album.id }, album.recent.find((item) => !item.video));
      }
      return next;
    });
  }

  function showAlbum(album: AlbumItem): void {
    const mine = ++screen;
    const place = { chatId, albumId: album.id };
    const photos: AlbumPhoto[] = [];
    const back = el("button", undefined, "← 所有相簿");
    back.type = "button";
    back.addEventListener("click", showAlbums);
    const all = el("button", undefined, "全部下載");
    all.type = "button";
    all.addEventListener("click", () => void saveAll(album, all));
    bar.replaceChildren(back, el("span", "panel-title", `${album.title}（${album.count}）`), all);
    const grid = el("div", "photo-grid");
    const pictureOf = (photo: AlbumPhoto, index: number): Picture => ({
      title: `${host.memberName(chatId, photo.from)}．${dateFmt.format(photo.createdTime)}`,
      kind: photo.video ? "video" : "image",
      load: () => download(place, photo),
      save: async () => {
        const path = await save({ defaultPath: fileName(album, photo, index), title: "另存新檔" });
        if (!path) return;
        await request("albums.save", { ...paramsOf(place, photo), path });
        host.toast(`已儲存：${path}`);
      },
    });
    paged(grid, "這本相簿是空的", async (cursor) => {
      const { photos: page, next } = await request<{ photos: AlbumPhoto[]; next?: string }>("albums.photos", { ...place, cursor });
      if (mine !== screen) return;
      for (const photo of page) {
        const index = photos.push(photo) - 1;
        const tile = el("button", "tile");
        tile.type = "button";
        tile.setAttribute("aria-label", photo.video ? "影片" : "圖片");
        if (photo.video) tile.append(icon("play", "play-icon"));
        tile.addEventListener("click", () => showPictures(photos.map(pictureOf), index));
        grid.append(tile);
        lazyTile(tile, place, photo);
      }
      return next;
    });
  }

  /** Saves a whole album into a folder, one picture after another. */
  async function saveAll(album: AlbumItem, button: HTMLButtonElement): Promise<void> {
    const folder = await pickFolder({ directory: true, title: "把整本相簿存到哪個資料夾？" });
    if (typeof folder !== "string") return;
    const place = { chatId, albumId: album.id };
    button.disabled = true;
    let index = 0;
    let failed = 0;
    try {
      let cursor: string | undefined;
      do {
        const page = await request<{ photos: AlbumPhoto[]; next?: string }>("albums.photos", { ...place, cursor });
        for (const photo of page.photos) {
          if (closed) return host.toast(`已停止下載，存了 ${index - failed} 個檔案`);
          button.textContent = `下載中 ${index + 1}/${album.count}`;
          const path = `${folder}\\${fileName(album, photo, index++)}`;
          await request("albums.save", { ...paramsOf(place, photo), path }).catch((e) => {
            failed++;
            console.warn("album file failed", e);
          });
        }
        cursor = page.next;
      } while (cursor);
      host.toast(failed ? `存了 ${index - failed} 個，有 ${failed} 個下載失敗` : `已儲存 ${index} 個檔案到 ${folder}`);
    } catch (e) {
      host.toast(`下載中斷：${errText(e)}`);
    } finally {
      button.disabled = false;
      button.textContent = "全部下載";
    }
  }

  showAlbums();
}
