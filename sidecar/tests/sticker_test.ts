// Stickers with words of their own: what is read from a message, and what is sent.

import type { Message } from "@evex-dev/linejs-types";
import assert from "node:assert/strict";
import { packageText } from "../src/stickers.ts";
import { stickerMetadata, toItem } from "../src/talk.ts";

const ME = "u" + "a".repeat(32);
const FRIEND = "u" + "b".repeat(32);
const NAME_ID = "32.9c587a68848864bb7dda7cc9d53c";

const received = (contentMetadata: Record<string, string>) =>
  toItem(
    {
      id: "1",
      from: FRIEND,
      to: ME,
      toType: "USER",
      contentType: "STICKER",
      createdTime: 1,
      contentMetadata: { STKID: "293948094", STKPKGID: "16897", STKVER: "9", STKTXT: "[スタンプ]", ...contentMetadata },
    } as unknown as Message,
    ME,
    false,
  );

Deno.test("訊息貼圖：讀出上面的文字", () => {
  const item = received({ STKOPT: "CT", STK_MESSAGE: "晚安\n明天見" });
  assert.deepEqual(item.sticker, {
    stickerId: "293948094", packageId: "16897", version: "9", animated: false, kind: "message", text: "晚安\n明天見",
  });
  assert.equal(item.preview, "[貼圖] 晚安 明天見");
  const plain = received({ STKOPT: "CT" });
  assert.deepEqual([plain.sticker?.kind, plain.sticker?.text, plain.preview], ["message", undefined, "[貼圖]"]);
});

Deno.test("隨你填貼圖：讀出文字圖片的編號，奇怪的編號不用", () => {
  assert.deepEqual(received({ STKOPT: "T", STK_IMG_TXT: NAME_ID }).sticker?.nameText, NAME_ID);
  const odd = received({ STKOPT: "T", STK_IMG_TXT: "32.../../../x?y" }).sticker;
  assert.deepEqual([odd?.kind, odd?.nameText], ["name", undefined]);
});

Deno.test("一般貼圖和動態貼圖不變", () => {
  assert.deepEqual([received({}).sticker?.kind, received({}).sticker?.animated], [undefined, false]);
  const moving = received({ STKOPT: "A" });
  assert.equal(moving.sticker?.animated, true);
  assert.match(moving.stickerUrl ?? "", /sticker_animation\.png$/);
});

Deno.test("傳送：每種貼圖帶上自己的資料", () => {
  const base = { stickerId: "1", packageId: "2", version: "3" };
  const common = { STKID: "1", STKPKGID: "2", STKVER: "3", STKTXT: "[貼圖]" };
  assert.deepEqual(stickerMetadata(base), common);
  assert.deepEqual(stickerMetadata({ ...base, animated: true }), { ...common, STKOPT: "A" });
  assert.deepEqual(stickerMetadata({ ...base, kind: "message", text: " 好\r\n的 " }), {
    ...common, STKOPT: "CT", STK_MESSAGE: "好\n的",
  });
  assert.deepEqual(stickerMetadata({ ...base, kind: "message", text: " " }), { ...common, STKOPT: "CT" });
  assert.deepEqual(stickerMetadata({ ...base, kind: "name", nameText: NAME_ID }), {
    ...common, STKOPT: "T", STK_IMG_TXT: NAME_ID,
  });
  assert.throws(() => stickerMetadata({ ...base, kind: "message", text: "字".repeat(101) }), /最多 100/);
});

Deno.test("收到再轉傳，文字還在", () => {
  const { sticker } = received({ STKOPT: "CT", STK_MESSAGE: "吃飯了" });
  assert.equal(stickerMetadata({ ...sticker }).STK_MESSAGE, "吃飯了");
});

Deno.test("貼圖包的種類與目前的文字", () => {
  const product = (stickerSummary: unknown) => ({ productTypeSummary: { stickerSummary } });
  assert.deepEqual(packageText(product({ stickerResourceType: "STATIC" })), {});
  assert.deepEqual(packageText(product({ stickerResourceType: "PER_STICKER_TEXT" })), { kind: "message" });
  assert.deepEqual(
    packageText(product({ stickerResourceType: "NAME_TEXT", nameTextProperty: { plainText: "小明", encryptedText: NAME_ID } })),
    { kind: "name", plainText: "小明", nameText: NAME_ID },
  );
  assert.deepEqual(packageText(product({ stickerResourceType: "NAME_TEXT" })), { kind: "name" });
  assert.deepEqual(packageText({}), {});
});
