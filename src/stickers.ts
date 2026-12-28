// The sticker picker: the account's sticker packages, their stickers, and recently used ones.
// The first click on a sticker previews it; clicking the preview (or the sticker again) sends it.
import { type OwnedPackage, type PackageDetail, type StickerInfo, request } from "./api";

const CDN = "https://stickershop.line-scdn.net/stickershop/v1";
const RECENT_MAX = 32;
const RECENT_TAB = "recent";

export function stickerImage(stickerId: string, animated = false): string {
  return `${CDN}/sticker/${stickerId}/android/${animated ? "sticker_animation.png" : "sticker.png"}`;
}

const packageIcon = (packageId: string) => `${CDN}/product/${packageId}/android/tab_on.png`;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function isSticker(value: unknown): value is StickerInfo {
  const s = value as StickerInfo;
  return !!s && typeof s.stickerId === "string" && typeof s.packageId === "string";
}

function status(text: string): HTMLElement {
  const node = document.createElement("div");
  node.className = "sticker-status";
  node.textContent = text;
  return node;
}

function stickerImg(sticker: StickerInfo): HTMLImageElement {
  const img = document.createElement("img");
  img.alt = "貼圖";
  img.loading = "lazy";
  img.referrerPolicy = "no-referrer";
  img.draggable = false;
  img.src = stickerImage(sticker.stickerId);
  return img;
}

interface PickerUi {
  panel: HTMLElement;
  tabs: HTMLElement;
  grid: HTMLElement;
}

export class StickerPicker {
  #ui: PickerUi;
  #onSend: (sticker: StickerInfo) => void;
  #account = "";
  #packages: OwnedPackage[] | null = null;
  #details = new Map<string, Promise<PackageDetail>>();
  #active = RECENT_TAB;
  #shown: StickerInfo[] = [];
  #selected: StickerInfo | null = null;
  #preview: HTMLButtonElement;

  constructor(ui: PickerUi, onSend: (sticker: StickerInfo) => void) {
    this.#ui = ui;
    this.#onSend = onSend;
    this.#preview = document.createElement("button");
    this.#preview.type = "button";
    this.#preview.className = "sticker-preview";
    this.#preview.title = "點一下傳送";
    this.#preview.hidden = true;
    this.#preview.addEventListener("click", () => this.#sendSelected());
    ui.panel.append(this.#preview);

    // Many packages overflow the tab bar sideways; let the normal mouse wheel scroll it.
    ui.tabs.addEventListener(
      "wheel",
      (e) => {
        if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
        ui.tabs.scrollLeft += e.deltaY;
        e.preventDefault();
      },
      { passive: false },
    );
    ui.tabs.addEventListener("click", (e) => {
      const tab = (e.target as HTMLElement).closest<HTMLElement>("[data-tab]");
      if (tab?.dataset.tab && tab.dataset.tab !== this.#active) {
        this.#active = tab.dataset.tab;
        this.#renderTabs();
        void this.#renderGrid();
      }
    });
    ui.grid.addEventListener("click", (e) => {
      const cell = (e.target as HTMLElement).closest<HTMLElement>("[data-index]");
      const sticker = cell ? this.#shown[Number(cell.dataset.index)] : undefined;
      if (!sticker) return;
      if (this.#selected?.stickerId === sticker.stickerId) this.#sendSelected();
      else this.#select(sticker);
    });
    // Animated stickers move while the pointer is over them.
    ui.grid.addEventListener("pointerover", (e) => this.#animate(e.target as HTMLElement, true));
    ui.grid.addEventListener("pointerout", (e) => this.#animate(e.target as HTMLElement, false));
  }

  setAccount(mid: string): void {
    this.#account = mid;
    this.#packages = null;
    this.#details.clear();
    this.#active = RECENT_TAB;
    this.close();
  }

  get isOpen(): boolean {
    return !this.#ui.panel.hidden;
  }

  toggle(): void {
    if (this.isOpen) this.close();
    else void this.open();
  }

  close(): void {
    this.#ui.panel.hidden = true;
    this.#select(null);
  }

  async open(): Promise<void> {
    this.#ui.panel.hidden = false;
    if (!this.#packages) {
      this.#ui.tabs.replaceChildren();
      this.#ui.grid.replaceChildren(status("載入貼圖…"));
      try {
        this.#packages = await request<OwnedPackage[]>("stickers.owned");
      } catch (e) {
        this.#ui.grid.replaceChildren(status(`無法載入貼圖：${errText(e)}`));
        return;
      }
      if (!this.#recent().length && this.#packages.length) this.#active = this.#packages[0].packageId;
    }
    this.#renderTabs();
    await this.#renderGrid();
  }

  #recentKey(): string {
    return `recentStickers:${this.#account}`;
  }

  #recent(): StickerInfo[] {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(this.#recentKey()) ?? "[]");
      return Array.isArray(value) ? value.filter(isSticker) : [];
    } catch {
      return [];
    }
  }

  #remember(sticker: StickerInfo): void {
    const list = [sticker, ...this.#recent().filter((s) => s.stickerId !== sticker.stickerId)];
    localStorage.setItem(this.#recentKey(), JSON.stringify(list.slice(0, RECENT_MAX)));
  }

  #renderTabs(): void {
    const frag = document.createDocumentFragment();
    const recent = document.createElement("button");
    recent.type = "button";
    recent.className = "sticker-tab recent-tab";
    recent.dataset.tab = RECENT_TAB;
    recent.title = "最近使用";
    recent.textContent = "最近";
    frag.append(recent);
    for (const pkg of this.#packages ?? []) {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "sticker-tab";
      tab.dataset.tab = pkg.packageId;
      tab.title = pkg.name || `貼圖 ${pkg.packageId}`;
      const icon = document.createElement("img");
      icon.alt = "";
      icon.loading = "lazy";
      icon.referrerPolicy = "no-referrer";
      icon.src = packageIcon(pkg.packageId);
      icon.addEventListener("error", () => icon.replaceWith((pkg.name || "?").slice(0, 1)));
      tab.append(icon);
      frag.append(tab);
    }
    for (const node of frag.children) {
      node.classList.toggle("active", (node as HTMLElement).dataset.tab === this.#active);
    }
    this.#ui.tabs.replaceChildren(frag);
    this.#ui.tabs.querySelector(".active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  #detail(pkg: OwnedPackage): Promise<PackageDetail> {
    let job = this.#details.get(pkg.packageId);
    if (!job) {
      job = request<PackageDetail>("stickers.package", { packageId: pkg.packageId, version: pkg.version });
      this.#details.set(pkg.packageId, job);
      job.catch(() => this.#details.delete(pkg.packageId));
    }
    return job;
  }

  async #renderGrid(): Promise<void> {
    const tab = this.#active;
    this.#select(null);
    if (tab === RECENT_TAB) {
      this.#show(this.#recent(), "還沒有最近使用的貼圖。點上面的貼圖包開始選吧。");
      return;
    }
    const pkg = this.#packages?.find((p) => p.packageId === tab);
    if (!pkg) return;
    this.#ui.grid.replaceChildren(status("載入中…"));
    try {
      const detail = await this.#detail(pkg);
      if (this.#active !== tab) return;
      const version = String(pkg.version || detail.version || 1);
      this.#show(
        detail.stickers.map((stickerId) => ({
          packageId: pkg.packageId,
          stickerId,
          version,
          animated: detail.animated,
        })),
        "這個貼圖包沒有貼圖",
      );
    } catch (e) {
      if (this.#active === tab) this.#ui.grid.replaceChildren(status(`無法載入這個貼圖包：${errText(e)}`));
    }
  }

  #show(stickers: StickerInfo[], emptyText: string): void {
    this.#shown = stickers;
    if (!stickers.length) {
      this.#ui.grid.replaceChildren(status(emptyText));
      return;
    }
    const frag = document.createDocumentFragment();
    stickers.forEach((sticker, index) => {
      const cell = document.createElement("button");
      cell.type = "button";
      cell.className = "sticker-cell";
      cell.dataset.index = String(index);
      cell.append(stickerImg(sticker));
      frag.append(cell);
    });
    this.#ui.grid.replaceChildren(frag);
    this.#ui.grid.scrollTop = 0;
  }

  #animate(target: HTMLElement, on: boolean): void {
    const cell = target.closest<HTMLElement>(".sticker-cell");
    const sticker = cell ? this.#shown[Number(cell.dataset.index)] : undefined;
    const img = cell?.querySelector("img");
    if (!sticker?.animated || !img) return;
    img.src = stickerImage(sticker.stickerId, on);
  }

  #select(sticker: StickerInfo | null): void {
    this.#selected = sticker;
    for (const cell of this.#ui.grid.querySelectorAll<HTMLElement>(".sticker-cell")) {
      cell.classList.toggle("selected", !!sticker && this.#shown[Number(cell.dataset.index)] === sticker);
    }
    if (!sticker) {
      this.#preview.hidden = true;
      this.#preview.replaceChildren();
      return;
    }
    const img = stickerImg(sticker);
    img.loading = "eager";
    img.src = stickerImage(sticker.stickerId, sticker.animated);
    const hint = document.createElement("span");
    hint.textContent = "點一下傳送";
    this.#preview.replaceChildren(img, hint);
    this.#preview.hidden = false;
  }

  #sendSelected(): void {
    const sticker = this.#selected;
    if (!sticker) return;
    this.#select(null);
    this.#remember(sticker);
    this.#onSend(sticker);
  }
}
