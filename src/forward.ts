// A dialog for choosing which chat to forward a message to.

import type { ChatSummary } from "./api";
import { pickFromList } from "./dialog";

/**
 * Shows the chats with a filter box and resolves to the one clicked, or null when the dialog is
 * closed. `avatar` draws a chat's picture the same way as the chat list.
 */
export function pickChat(
  chats: ChatSummary[],
  title: string,
  avatar: (name: string, picture?: string) => HTMLElement,
): Promise<ChatSummary | null> {
  return pickFromList(chats, {
    title,
    placeholder: "搜尋聊天",
    empty: "找不到符合的聊天",
    name: (chat) => chat.name,
    picture: (chat) => chat.picture,
    avatar,
  });
}
