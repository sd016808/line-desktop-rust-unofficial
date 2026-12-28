// How messages that were taken back (收回) read in the history.

import assert from "node:assert/strict";
import type { Message } from "@evex-dev/linejs-types";
import { toItem } from "../src/talk.ts";

const ME = "u" + "a".repeat(32);
const FRIEND = "u" + "b".repeat(32);
const GROUP = "c" + "1".repeat(32);

const message = (fields: Record<string, unknown>) =>
  ({ id: "600000000000000001", from: FRIEND, to: GROUP, toType: "GROUP", createdTime: 1000, ...fields }) as unknown as Message;

Deno.test("收回的圖片：顯示成已收回，不再當成圖片下載", () => {
  // What LINE's history holds for one: still an IMAGE, with its old size and object id.
  const contentMetadata = { UNSENT: "true", SILENTLY_UNSENT: "false", OID: "x", FILE_SIZE: "123456", SID: "emi" };
  const item = toItem(message({ contentType: "IMAGE", contentMetadata }), ME, false, GROUP);
  assert.equal(item.unsent, true);
  assert.equal(item.media, undefined);
  assert.equal(item.preview, "已收回訊息");
  assert.equal(item.isMine, false);
  const mine = toItem(message({ from: ME, contentType: "NONE", text: "", contentMetadata }), ME, false, GROUP);
  assert.equal(mine.preview, "你已收回訊息");
});

Deno.test("沒有收回的圖片照常顯示", () => {
  const item = toItem(message({ contentType: "IMAGE", contentMetadata: { UNSENT: "false" } }), ME, false, GROUP);
  assert.equal(item.unsent, undefined);
  assert.equal(item.media?.kind, "image");
});
