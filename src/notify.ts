// Desktop notifications, the unread count in the window title, and flashing the taskbar button.

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";

const BASE_TITLE = "Line Desktop Rust（非官方）";

export const notifySettings = {
  /** Show a Windows notification for new messages. */
  enabled: localStorage.getItem("notify.enabled") !== "false",
  /** Put the message text in the notification (off: only who it is from). */
  preview: localStorage.getItem("notify.preview") !== "false",
};

export function setNotifySetting(key: keyof typeof notifySettings, value: boolean): void {
  notifySettings[key] = value;
  localStorage.setItem(`notify.${key}`, String(value));
  if (key === "enabled" && value) void allowed();
}

let permission: Promise<boolean> | null = null;

function allowed(): Promise<boolean> {
  permission ??= (async () => {
    try {
      if (await isPermissionGranted()) return true;
      return (await requestPermission()) === "granted";
    } catch {
      return false;
    }
  })();
  return permission;
}

export async function notify(title: string, body: string): Promise<void> {
  if (!notifySettings.enabled || !(await allowed())) return;
  try {
    sendNotification({ title, body: notifySettings.preview ? body : "傳來一則新訊息" });
  } catch (e) {
    console.warn("notification failed", e);
  }
}

/** A notification about the app itself, shown even when message notifications are off. */
export async function notifyAboutApp(title: string, body: string): Promise<void> {
  if (!(await allowed())) return;
  try {
    sendNotification({ title, body });
  } catch (e) {
    console.warn("notification failed", e);
  }
}

let shownTitle = "";

/**
 * Puts the number of unread messages in front of the window title, like "(3) Line Desktop Rust", and
 * in the tray icon's tooltip.
 */
export function showUnread(total: number): void {
  const title = total > 0 ? `(${total > 999 ? "999+" : total}) ${BASE_TITLE}` : BASE_TITLE;
  if (title === shownTitle) return;
  shownTitle = title;
  // Everything has been read, perhaps on the phone: stop flashing for it.
  if (total === 0) getCurrentWindow().requestUserAttention(null).catch(() => {});
  getCurrentWindow().setTitle(title).catch(() => {});
  invoke("set_tray_unread", { count: Math.min(total, 999_999) }).catch(() => {});
}

/** Flashes the taskbar button until the window is brought to the front. */
export function flashTaskbar(): void {
  getCurrentWindow().requestUserAttention(UserAttentionType.Informational).catch(() => {});
}
