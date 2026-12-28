// Counting an upload as it goes out, against a server on this computer: nothing here reaches LINE.
import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import type { Client } from "@evex/linejs";
import { BaseClient } from "@evex/linejs/base";
import { countedUpload, uploading } from "../src/obs.ts";
import { sendUpload } from "../src/send.ts";

const serve = (handler: (request: Request) => Response | Promise<Response>) => {
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, handler);
  return { url: `http://127.0.0.1:${server.addr.port}/r/talk/m/reqseq`, stop: () => server.shutdown() };
};

Deno.test("an upload arrives whole, with its length, and is counted on the way", async () => {
  const file = new Uint8Array(crypto.randomBytes(3 * 1024 * 1024 + 11));
  let seen: { length: string | null; type: string | null; same: boolean } | undefined;
  const { url, stop } = serve(async (request) => {
    const body = Buffer.from(await request.arrayBuffer());
    seen = {
      length: request.headers.get("content-length"),
      type: request.headers.get("x-obs-params"),
      same: body.equals(file),
    };
    return new Response(null, { status: 201, headers: { "x-obs-oid": "abc" } });
  });
  const steps: number[] = [];
  const request = new Request(url, { method: "POST", body: new Blob([file]), headers: { "x-obs-params": "p" } });
  const response = await countedUpload(request, (bytes) => steps.push(bytes));
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("x-obs-oid"), "abc");
  assert.deepEqual(seen, { length: String(file.length), type: "p", same: true });
  assert.equal(steps.reduce((a, b) => a + b), file.length);
  assert.ok(steps.length > 40);
  await stop();
});

Deno.test("a refusal comes back with its reason", async () => {
  const { url, stop } = serve(async (request) => {
    await request.arrayBuffer();
    return new Response("no", { status: 413, headers: { "x-line-obs-talk-exception": "e" } });
  });
  const response = await countedUpload(new Request(url, { method: "POST", body: new Uint8Array(200_000) }), () => {});
  assert.equal(response.status, 413);
  assert.equal(response.headers.get("x-line-obs-talk-exception"), "e");
  assert.equal(await response.text(), "no");
  await stop();
});

Deno.test("no connection is an error, not a hang", async () => {
  const { url, stop } = serve(() => new Response());
  await stop();
  await assert.rejects(countedUpload(new Request(url, { method: "POST", body: new Uint8Array(10) }), () => {}));
});

Deno.test("linejs's own fetch still knows which upload it belongs to", async () => {
  let found = false;
  const base = new BaseClient({
    device: "ANDROIDSECONDARY",
    fetch: (() => (found = !!uploading.getStore(), Promise.resolve(new Response("{}")))) as unknown as typeof fetch,
  });
  await uploading.run(() => {}, () => base.fetch("https://obs.line-apps.com/r/x", { method: "POST", body: "x" }));
  assert.ok(found);
});

Deno.test("an encrypted picture, which goes out twice, fills the bar once", async () => {
  const size = 1000;
  const progress: number[] = [];
  const client = {
    base: {
      e2ee: { encryptE2EEMessage: () => Promise.resolve() },
      obs: {
        uploadMediaByE2EE: () => {
          for (const bytes of [600, 432, 600, 432]) uploading.getStore()!(bytes);
          return Promise.resolve({ id: "1" });
        },
      },
    },
  } as unknown as Client;
  const upload = { bytes: new Uint8Array(size), name: "a.jpg", mime: "image/jpeg", type: "image" as const };
  await sendUpload(client, "u" + "a".repeat(32), "c" + "b".repeat(32), upload, [], (sent, total) => {
    assert.equal(total, size);
    progress.push(sent);
  });
  assert.deepEqual(progress, [300, 516, 816, 1000]);
});
