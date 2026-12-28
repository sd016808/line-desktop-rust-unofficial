// Sending files and text: refused uploads, the fallback to unencrypted sending, and file types.
// Nothing here reaches LINE: the client is a stand-in and fetch is replaced.

import type { Client } from "@evex/linejs";
import assert from "node:assert/strict";
import { redact } from "../src/io.ts";
import { type Upload, uploadTypeOf, videoDurationMs } from "../src/media.ts";
import { lineFetch, refusalReason } from "../src/obs.ts";
import { sealedOrPlain, sendUpload } from "../src/send.ts";

const ME = "u" + "a".repeat(32);
const GROUP = "c" + "b".repeat(32);
const ROOM = "r" + "d".repeat(32);

const talkException = (body: unknown) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(body))));

interface Fake {
  /** What the stand-in client was asked to do, in order. */
  calls: string[];
  client: Client;
}

/** A stand-in for the linejs client; each step fails when `fail` returns an error for it. */
function fakeClient(fail: (step: string, nth: number) => Error | undefined, recent: unknown[] = []): Fake {
  const calls: string[] = [];
  // deno-lint-ignore require-await
  const step = async (name: string) => {
    calls.push(name);
    const error = fail(name, calls.filter((c) => c === name).length);
    if (error) throw error;
  };
  const client = {
    base: {
      e2ee: {
        encryptE2EEMessage: () => step("check"),
        tryRegisterE2EEGroupKey: () => step("newKey"),
      },
      obs: {
        uploadMediaByE2EE: async () => {
          await step("sealed");
          return { id: "111" };
        },
        uploadObjTalk: async () => {
          await step("plain");
          return { objId: "222", objHash: "", headers: new Headers() };
        },
      },
      talk: {
        getRecentMessagesV2: async () => {
          await step("lookup");
          return recent;
        },
      },
    },
  };
  return { calls, client: client as unknown as Client };
}

const upload: Upload = { bytes: new Uint8Array([1, 2, 3]), name: "a.txt", mime: "text/plain", type: "file" };

Deno.test("說明 LINE 拒絕上傳的原因", () => {
  assert.equal(
    refusalReason(500, talkException({ errorCode: 49, reason: "不支援 file" })),
    "HTTP 500, NOT_SUPPORT_SEND_FILE: 不支援 file",
  );
  assert.equal(refusalReason(500, talkException({ errorCode: 123456 })), "HTTP 500, 錯誤代碼 123456");
  assert.equal(refusalReason(415, null), "HTTP 415");
  assert.equal(refusalReason(500, "不是 base64"), "HTTP 500");
});

Deno.test("被拒絕的上傳會變成錯誤，其他請求不受影響", async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = () =>
      Promise.resolve(
        new Response("", {
          status: 500,
          headers: { "x-line-obs-talk-exception": talkException({ errorCode: 9, reason: "invalid mid" }) },
        }),
      );
    const post = { method: "POST", body: new Blob(["x"]) };
    await assert.rejects(lineFetch("https://obs.line-apps.com/r/talk/m/reqseq", post), /INVALID_MID: invalid mid/);
    // Downloads and Talk calls keep their own handling of the status.
    assert.equal((await lineFetch("https://obs.line-apps.com/r/talk/m/1")).status, 500);
    assert.equal((await lineFetch("https://legy.line-apps.com/S4", post)).status, 500);
    globalThis.fetch = () => Promise.resolve(new Response("", { status: 201 }));
    assert.equal((await lineFetch(new Request("https://obs.line-apps.com/r/talk/m/1", post))).status, 201);
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("能加密就加密傳送", async () => {
  const { calls, client } = fakeClient(() => undefined);
  assert.equal((await sendUpload(client, ME, GROUP, upload, [0])).id, "111");
  assert.deepEqual(calls, ["check", "sealed"]);
});

for (
  const reason of [
    "Not support E2EE",
    "E2EE_RETRY_PLAIN: member settings off",
    "E2EE_GROUP_TOO_MANY_MEMBERS",
    "E2EE_RECEIVER_DISABLED",
  ]
) {
  Deno.test(`聊天不能加密（${reason}）：不先上傳加密檔，直接一般傳送`, async () => {
    const mine = { id: "333", from: ME, contentType: "FILE", createdTime: Date.now() };
    const others = [
      { id: "1", from: ME, contentType: "FILE", createdTime: Date.now() - 3_600_000 },
      { id: "2", from: GROUP, contentType: "FILE", createdTime: Date.now() },
      { id: "3", from: ME, contentType: "NONE", createdTime: Date.now() },
    ];
    const { calls, client } = fakeClient((s) => (s === "check" ? new Error(reason) : undefined), [...others, mine]);
    assert.equal((await sendUpload(client, ME, GROUP, upload, [0])).id, "333");
    assert.deepEqual(calls, ["check", "plain", "lookup"]);
  });
}

Deno.test("群組成員變動：換新金鑰後再加密傳一次", async () => {
  const { calls, client } = fakeClient((s, nth) =>
    s === "sealed" && nth === 1 ? new Error("E2EE_RECREATE_GROUP_KEY") : undefined
  );
  assert.equal((await sendUpload(client, ME, GROUP, upload, [0])).id, "111");
  assert.deepEqual(calls, ["check", "sealed", "newKey", "check", "sealed"]);
});

Deno.test("舊式多人聊天室：一般傳送", async () => {
  const { calls, client } = fakeClient(() => undefined);
  assert.equal((await sendUpload(client, ME, ROOM, upload, [0])).id, "222");
  assert.deepEqual(calls, ["plain", "lookup"]);
});

Deno.test("檔案已送出但查不到訊息：不當成傳送失敗", async () => {
  const { calls, client } = fakeClient((s) => (s === "lookup" ? new Error("network down") : undefined));
  assert.equal((await sendUpload(client, ME, ROOM, upload, [0, 0])).id, "222");
  assert.deepEqual(calls, ["plain", "lookup", "lookup"]);
});

Deno.test("其他錯誤不會改用沒加密的方式傳送", async () => {
  const { calls, client } = fakeClient((s) => (s === "sealed" ? new Error("network down") : undefined));
  await assert.rejects(sendUpload(client, ME, GROUP, upload, [0]), /network down/);
  assert.deepEqual(calls, ["check", "sealed"]);
  await assert.rejects(
    sealedOrPlain(client, GROUP, () => Promise.reject(new Error("ABUSE_BLOCK")), () => Promise.resolve(1)),
    /ABUSE_BLOCK/,
  );
});

Deno.test("一般傳送被拒絕：說出原因，不當成已送出", async () => {
  const { calls, client } = fakeClient((s) =>
    s === "check"
      ? new Error("E2EE_RETRY_PLAIN")
      : s === "plain"
      ? new Error("上傳被 LINE 拒絕（HTTP 500, NOT_SUPPORT_SEND_FILE: x）")
      : undefined
  );
  await assert.rejects(sendUpload(client, ME, GROUP, upload, [0]), /這個聊天不能傳送檔案.*NOT_SUPPORT_SEND_FILE/);
  assert.deepEqual(calls, ["check", "plain"]);
});

Deno.test("依檔案內容決定傳送類型", () => {
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const webp = new TextEncoder().encode("RIFF0000WEBPVP8 ");
  const mp4 = new TextEncoder().encode("\0\0\0\u0010ftypisom0000");
  assert.equal(uploadTypeOf("照片.JPG", jpg), "image");
  assert.equal(uploadTypeOf("照片.jpg", webp), "file");
  assert.equal(uploadTypeOf("動圖.png", new TextEncoder().encode("GIF89a000000")), "gif");
  assert.equal(uploadTypeOf("影片.mp4", mp4), "video");
  assert.equal(uploadTypeOf("影片.mp4", new Uint8Array(16)), "file");
  assert.equal(uploadTypeOf("文件.pdf", jpg), "file");
});

/** A made-up MP4: `ftyp`, then a `moov` holding only the movie header. */
function mp4(version: 0 | 1, scale: number, duration: number): Uint8Array {
  const text = new TextEncoder();
  const box = (type: string, ...content: Uint8Array[]) => {
    const size = 8 + content.reduce((sum, c) => sum + c.length, 0);
    const out = new Uint8Array(size);
    new DataView(out.buffer).setUint32(0, size);
    out.set(text.encode(type), 4);
    let at = 8;
    for (const c of content) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  };
  const header = new Uint8Array(version ? 112 : 100);
  const view = new DataView(header.buffer);
  header[0] = version;
  if (version) {
    view.setUint32(20, scale);
    view.setBigUint64(24, BigInt(duration));
  } else {
    view.setUint32(12, scale);
    view.setUint32(16, duration);
  }
  const parts = [box("ftyp", text.encode("isom0000")), box("free", new Uint8Array(40)), box("moov", box("mvhd", header))];
  const file = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const part of parts) {
    file.set(part, at);
    at += part.length;
  }
  return file;
}

Deno.test("讀出影片長度", () => {
  assert.equal(videoDurationMs({ type: "video", bytes: mp4(0, 600, 7500) }), 12_500);
  assert.equal(videoDurationMs({ type: "video", bytes: mp4(1, 90_000, 270_000) }), 3000);
  assert.equal(videoDurationMs({ type: "video", bytes: mp4(0, 0, 100) }), undefined);
  assert.equal(videoDurationMs({ type: "video", bytes: new Uint8Array(64) }), undefined);
  assert.equal(videoDurationMs({ type: "file", bytes: mp4(0, 600, 7500) }), undefined);
});

Deno.test("記錄檔不含帳號識別碼與長字串", () => {
  const line = redact(`NOT_FOUND: ${ME} token eyJ${"x".repeat(60)} C:\\Users\\a\\b.txt`);
  assert.equal(line, "NOT_FOUND: u…aaaa token <63 字元> C:\\Users\\a\\b.txt");
});
