// Pinned chats, kept on this computer for each account: LINE does not sync pins between devices.

let storageKey = "pinnedChats";
let pinned: string[] = [];

export function loadPins(accountMid: string): void {
  storageKey = `pinnedChats:${accountMid}`;
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    pinned = Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    pinned = [];
  }
}

export function isPinned(chatId: string): boolean {
  return pinned.includes(chatId);
}

/** Pins or unpins a chat and returns whether it is pinned now. */
export function togglePin(chatId: string): boolean {
  pinned = isPinned(chatId) ? pinned.filter((id) => id !== chatId) : [chatId, ...pinned];
  localStorage.setItem(storageKey, JSON.stringify(pinned));
  return isPinned(chatId);
}

/** Sorts in place: pinned chats first (last pinned on top), then by latest message. */
export function sortChats<T extends { id: string; lastTime: number }>(chats: T[]): void {
  chats.sort((a, b) => {
    const pa = pinned.indexOf(a.id);
    const pb = pinned.indexOf(b.id);
    if (pa >= 0 || pb >= 0) {
      if (pa < 0) return 1;
      if (pb < 0) return -1;
      return pa - pb;
    }
    return b.lastTime - a.lastTime;
  });
}
