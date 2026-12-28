// New versions: looked for now and then, downloaded quietly, and installed when the user says so.
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { errText } from "./dom";

const FIRST_LOOK = 15_000;
const EVERY = 6 * 60 * 60_000;

interface UpdateUi {
  bar: HTMLElement;
  text: HTMLElement;
  install: HTMLButtonElement;
  later: HTMLButtonElement;
}

interface UpdateHost {
  toast(text: string): void;
  /** Why updating would get in the way right now, or null. */
  busy(): string | null;
}

export const updateSettings = { auto: localStorage.getItem("autoUpdate") !== "false" };

let ui: UpdateUi;
let host: UpdateHost;
let looking: Promise<string | null> | null = null;
/** A version the user has put off until the next start. */
let putOff = "";

export function setAutoUpdate(on: boolean): void {
  updateSettings.auto = on;
  localStorage.setItem("autoUpdate", String(on));
  if (on) void quietly();
}

/** Resolves to the new version once it is ready to install, or null when there is none. */
function look(): Promise<string | null> {
  looking ??= invoke<{ version: string } | null>("update_fetch")
    .then((found) => found?.version ?? null)
    .finally(() => (looking = null));
  return looking;
}

function offer(version: string): void {
  ui.text.textContent = `新版本 ${version} 已經下載好了。`;
  ui.later.onclick = () => {
    putOff = version;
    ui.bar.hidden = true;
  };
  ui.bar.hidden = false;
}

async function quietly(): Promise<void> {
  if (!updateSettings.auto) return;
  try {
    const version = await look();
    if (version && version !== putOff) offer(version);
  } catch (e) {
    console.warn("update check failed", errText(e)); // offline, most likely; there is a next time
  }
}

/** 「檢查更新」 in the settings: says what it finds. */
export async function checkForUpdate(): Promise<void> {
  host.toast("正在檢查更新，有新版本會直接下載…");
  try {
    const version = await look();
    if (version) offer(version);
    else host.toast(`已經是最新版本（${await getVersion()}）`);
  } catch (e) {
    host.toast(`無法檢查更新：${errText(e)}`);
  }
}

export function initUpdates(elements: UpdateUi, owner: UpdateHost): void {
  ui = elements;
  host = owner;
  ui.install.addEventListener("click", async () => {
    const reason = host.busy();
    if (reason) return host.toast(reason);
    ui.install.disabled = true;
    try {
      await invoke("update_install"); // does not come back: the installer takes over
    } catch (e) {
      host.toast(`無法更新：${errText(e)}`);
    } finally {
      ui.install.disabled = false;
    }
  });
  // The development version is not one that was installed.
  if (import.meta.env.DEV) return;
  setTimeout(() => void quietly(), FIRST_LOOK);
  setInterval(() => void quietly(), EVERY);
}
