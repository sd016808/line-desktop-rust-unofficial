// Message media: loading files through the sidecar's cache, and the full-window viewer.
import { convertFileSrc } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { type MediaFile, type MessageItem, request } from "./api";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Something to look at in the viewer. */
export interface Picture {
  title: string;
  kind: "image" | "video";
  /** Gets it ready and returns its address. */
  load: () => Promise<string>;
  /** A video that plays while it downloads; `load` is the way out if that fails. */
  stream?: string;
  save?: () => Promise<void>;
}

// A chat full of pictures must not start dozens of downloads at once.
const MAX_PARALLEL = 4;
let running = 0;
const waiting: Array<() => void> = [];

export function limited<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      running++;
      fn()
        .then(resolve, reject)
        .finally(() => {
          running--;
          waiting.shift()?.();
        });
    };
    if (running < MAX_PARALLEL) run();
    else waiting.push(run);
  });
}

const jobs = new Map<string, Promise<MediaFile>>();
/** URLs of files already loaded, so re-rendering a chat shows them at once. */
const urls = new Map<string, string>();

const keyOf = (messageId: string, preview: boolean) => `${messageId}:${preview ? "p" : "f"}`;

export function knownUrl(messageId: string, preview: boolean): string | undefined {
  return urls.get(keyOf(messageId, preview)) ?? (preview ? urls.get(keyOf(messageId, false)) : undefined);
}

export function loadMedia(messageId: string, preview: boolean): Promise<MediaFile> {
  const key = keyOf(messageId, preview);
  let job = jobs.get(key);
  if (!job) {
    job = limited(() => request<MediaFile>("media.get", { messageId, preview }));
    jobs.set(key, job);
    job.then(
      (file) => urls.set(key, convertFileSrc(file.path)),
      () => jobs.delete(key), // let a later attempt retry
    );
  }
  return job;
}

export function clearMediaState(): void {
  jobs.clear();
  urls.clear();
}

/** The address of a message's video, which plays while it downloads. */
export const streamUrl = (messageId: string) => knownUrl(messageId, false) ?? convertFileSrc(messageId, "stream");

/** Downloads a message's file and saves a copy where the user picks. */
export async function saveMessageFile(message: MessageItem, toast: (text: string) => void): Promise<void> {
  try {
    const file = await loadMedia(message.id, false);
    const path = await save({ defaultPath: file.name, title: "另存新檔" });
    if (!path) return;
    await request("media.save", { messageId: message.id, path });
    toast(`已儲存：${path}`);
  } catch (e) {
    toast(`無法儲存：${errText(e)}`);
  }
}

// ---------- viewer ----------

interface ViewerUi {
  root: HTMLElement;
  title: HTMLElement;
  body: HTMLElement;
  save: HTMLButtonElement;
  close: HTMLButtonElement;
  previous: HTMLButtonElement;
  next: HTMLButtonElement;
}

let viewer: ViewerUi | null = null;
let viewing: Picture | null = null;
let shown: Picture[] = [];

function status(text: string): HTMLElement {
  const node = document.createElement("div");
  node.className = "viewer-status";
  node.textContent = text;
  return node;
}

export function initViewer(ui: ViewerUi, toast: (text: string) => void): void {
  viewer = ui;
  ui.close.addEventListener("click", closeViewer);
  ui.body.addEventListener("click", (e) => {
    if (e.target === ui.body) closeViewer();
  });
  ui.save.addEventListener("click", () => {
    viewing?.save?.().catch((e) => toast(`無法儲存：${errText(e)}`));
  });
  ui.previous.addEventListener("click", () => step(-1));
  ui.next.addEventListener("click", () => step(1));
  window.addEventListener("keydown", (e) => {
    if (ui.root.hidden) return;
    if (e.key === "Escape") closeViewer();
    // In a video the arrows move through the video.
    else if (viewing?.kind === "video") return;
    else if (e.key === "ArrowLeft") step(-1);
    else if (e.key === "ArrowRight") step(1);
  });
}

export function closeViewer(): void {
  if (!viewer) return;
  viewer.root.hidden = true;
  viewer.body.replaceChildren(); // stops a playing video
  viewer.body.classList.remove("actual-size");
  viewing = null;
}

/**
 * A picture fitted to the window. When fitting shrank it, a click shows it at full size (scroll to
 * look around, centred on the spot clicked) and another click fits it again.
 */
function zoomableImage(body: HTMLElement, url: string, name: string): HTMLImageElement {
  const img = document.createElement("img");
  img.alt = name;
  img.draggable = false;
  const shrunk = () => img.naturalWidth > img.clientWidth + 1 || img.naturalHeight > img.clientHeight + 1;
  img.addEventListener("load", () => img.classList.toggle("zoomable", shrunk()));
  img.addEventListener("click", (e) => {
    if (body.classList.contains("actual-size")) {
      body.classList.remove("actual-size");
      img.classList.toggle("zoomable", shrunk());
      return;
    }
    if (!shrunk()) return;
    const rect = img.getBoundingClientRect();
    const fx = (e.clientX - rect.left) / rect.width;
    const fy = (e.clientY - rect.top) / rect.height;
    body.classList.add("actual-size");
    body.scrollLeft = fx * img.naturalWidth - body.clientWidth / 2;
    body.scrollTop = fy * img.naturalHeight - body.clientHeight / 2;
  });
  img.src = url;
  return img;
}

function step(by: number): void {
  const index = viewing ? shown.indexOf(viewing) + by : -1;
  if (index >= 0 && index < shown.length) void show(shown[index]);
}

/** Shows one of some pictures full-window; the arrows lead to the others. */
export function showPictures(pictures: Picture[], index: number): void {
  shown = pictures;
  void show(pictures[index]);
}

function playStream(ui: ViewerUi, picture: Picture, url: string): void {
  const video = document.createElement("video");
  const wait = status("載入中…");
  wait.classList.add("over-video");
  const waiting = (on: boolean) => () => (wait.hidden = !on);
  video.addEventListener("waiting", waiting(true));
  for (const event of ["playing", "canplay", "pause"]) video.addEventListener(event, waiting(false));
  video.addEventListener("error", () => {
    if (viewing !== picture || !video.isConnected) return;
    // Downloading it whole either works or tells what is wrong.
    void show({ ...picture, stream: undefined });
  });
  video.controls = true;
  video.autoplay = true;
  video.src = url;
  ui.body.replaceChildren(video, wait);
}

async function show(picture: Picture): Promise<void> {
  const ui = viewer;
  if (!ui) return;
  viewing = picture;
  const { kind, title } = picture;
  const index = shown.indexOf(picture);
  ui.body.classList.remove("actual-size");
  ui.title.textContent = shown.length > 1 ? `${index + 1}/${shown.length}　${title}` : title;
  ui.save.hidden = !picture.save;
  ui.previous.hidden = ui.next.hidden = shown.length < 2;
  ui.previous.disabled = index === 0;
  ui.next.disabled = index === shown.length - 1;
  if (picture.stream) {
    ui.root.hidden = false;
    return playStream(ui, picture, picture.stream);
  }
  ui.body.replaceChildren(status(kind === "video" ? "影片下載中…" : "載入中…"));
  ui.root.hidden = false;
  try {
    const url = await picture.load();
    if (viewing !== picture) return;
    let node: HTMLElement;
    if (kind === "video") {
      const video = document.createElement("video");
      video.src = url;
      video.controls = true;
      video.autoplay = true;
      node = video;
    } else {
      node = zoomableImage(ui.body, url, title);
    }
    node.addEventListener("error", () => {
      if (viewing === picture) ui.body.replaceChildren(status("無法顯示"));
    });
    ui.body.replaceChildren(node);
  } catch (e) {
    if (viewing === picture) ui.body.replaceChildren(status(`無法載入：${errText(e)}`));
  }
}

/** Shows a message's picture or video full-window, downloading it first if needed. */
export function openViewer(message: MessageItem, toast: (text: string) => void): void {
  const kind = message.media?.kind === "video" ? "video" : "image";
  showPictures([{
    title: message.media?.name ?? (kind === "video" ? "影片" : "圖片"),
    kind,
    load: async () => convertFileSrc((await loadMedia(message.id, false)).path),
    stream: kind === "video" ? streamUrl(message.id) : undefined,
    save: () => saveMessageFile(message, toast),
  }], 0);
}
