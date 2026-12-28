// Closing the window can leave the app running in the notification area (system tray), like
// LINE's own desktop app, so new messages keep coming in and raising notifications.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export const traySettings = {
  closeToTray: localStorage.getItem("closeToTray") !== "false",
};

function apply(): void {
  invoke("set_close_to_tray", { enabled: traySettings.closeToTray }).catch((e) => {
    console.warn("set_close_to_tray failed", e);
  });
}

export function setCloseToTray(enabled: boolean): void {
  traySettings.closeToTray = enabled;
  localStorage.setItem("closeToTray", String(enabled));
  apply();
}

/** Sends the saved setting to the app and calls `onHidden` each time the window goes to the tray. */
export async function initTray(onHidden: () => void): Promise<void> {
  apply();
  await listen("hidden-to-tray", () => onHidden());
}
