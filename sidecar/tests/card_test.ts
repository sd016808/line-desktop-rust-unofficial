// Cards reach the app with their layout; without one they stay a line of text.
import type { Message } from "@evex-dev/linejs-types";
import assert from "node:assert/strict";
import { toItem } from "../src/talk.ts";

const ME = "u" + "a".repeat(32);
const message = (contentType: string, contentMetadata: Record<string, string>) =>
  ({ id: "1", from: "u" + "b".repeat(32), to: ME, contentType, contentMetadata, createdTime: 1 }) as unknown as Message;

Deno.test("cards and image maps keep their layout", () => {
  const card = toItem(message("FLEX", { ALT_TEXT: "邀請", FLEX_JSON: '{"type":"bubble"}' }), ME, false);
  assert.equal(card.flex, '{"type":"bubble"}');
  assert.equal(card.preview, "邀請");
  const map = toItem(message("RICH", { ALT_TEXT: "圖", DOWNLOAD_URL: "https://x.test/a", MARKUP_JSON: "{}" }), ME, false);
  assert.deepEqual(map.rich, { url: "https://x.test/a", markup: "{}" });
  assert.equal(toItem(message("RICH", { ALT_TEXT: "圖" }), ME, false).rich, undefined);
  assert.equal(toItem(message("FLEX", { FLEX_JSON: "{}", UNSENT: "true" }), ME, false).flex, undefined);
});
