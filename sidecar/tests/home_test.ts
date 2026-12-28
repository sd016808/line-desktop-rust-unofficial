// Profiles, notes and albums against pretend web services.
import assert from "node:assert/strict";
import type { Client } from "@evex/linejs";
import { getPhoto, listAlbums, listPhotos } from "../src/albums.ts";
import { addComment, createNote, deleteNote, likeNote, listComments, listNotes } from "../src/notes.ts";
import { profile } from "../src/people.ts";

const ME = "u" + "a".repeat(32), FRIEND = "u" + "b".repeat(32), STRANGER = "u" + "c".repeat(32);
const GROUP = "c" + "1".repeat(32), HOME = "o" + "2".repeat(32);

interface Seen { verb: string; path: string; query: Record<string, string>; headers: Headers; body: Uint8Array }
type Answer = { status?: number; real?: number; json?: unknown; bytes?: Uint8Array };

function setUp(answers: Record<string, unknown | ((seen: Seen) => Answer)>) {
  const seen: Seen[] = [];
  let tokens = 0;
  const base = {
    profile: { mid: ME },
    authToken: "login",
    request: { endpoint: "legy.line-apps.com", userAgent: "ua", systemType: "app" },
    channel: { approveChannelAndIssueChannelToken: () => Promise.resolve({ channelAccessToken: `token-${++tokens}` }) },
    relation: {
      getContactsV3: () => Promise.resolve({ responses: [{
        targetUserMid: FRIEND, userType: "USER",
        targetProfileDetail: { profileName: "Ming", picturePath: "/pic", statusMessage: { content: "hi(love)", meta: {
          REPLACE: JSON.stringify({ sticon: { resources: [{ S: 2, E: 8, productId: "p1", sticonId: "001" }] } }) } } },
        friendDetail: { user: { overriddenName: "小明" } }, blockDetail: { notBlocked: {} },
      }] }),
    },
    fetch: async (input: string, init: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const entry: Seen = { verb: request.headers.get("x-lhm") ?? request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: request.headers, body: new Uint8Array(await request.arrayBuffer()) };
      seen.push(entry);
      const plan = answers[url.pathname];
      const answer: Answer = typeof plan === "function" ? plan(entry) : { json: { code: 0, message: "success", result: plan } };
      const headers = new Headers(answer.real ? { "x-lc": String(answer.real) } : {});
      return new Response(answer.bytes as BodyInit ?? (answer.json === undefined ? "" : JSON.stringify(answer.json)), { status: answer.status ?? 200, headers });
    },
  };
  return { client: { base } as unknown as Client, seen, json: (at: number) => JSON.parse(new TextDecoder().decode(seen[at].body)) };
}

const NT = "/ext/note/nt/api/v57";
const SYNC = { updated: [{ groupId: HOME, userMid: FRIEND }] };

Deno.test("個人檔案：自訂名稱、原本的名字、封面、狀態消息", async () => {
  const { client } = setUp({ "/hm/api/v1/home/cover.json": { isDefaultCover: false, coverObsInfo: { serviceName: "myhome", obsNamespace: "c", objectId: "abc" } } });
  assert.deepEqual(await profile(client, { mid: FRIEND }), {
    mid: FRIEND, name: "小明", ownName: "Ming",
    picture: "https://profile.line-scdn.net/pic/preview", fullPicture: "https://profile.line-scdn.net/pic",
    cover: "https://obs.line-scdn.net/r/myhome/c/abc/w750", status: "hi(love)",
    emojis: [{ start: 2, end: 8, url: "https://stickershop.line-scdn.net/sticonshop/v1/sticon/p1/iPhone/001.png" }],
    friend: true, blocked: false, official: false,
  });
});

Deno.test("個人檔案：拿不到封面也照樣顯示", async () => {
  const { client } = setUp({ "/hm/api/v1/home/cover.json": () => ({ status: 200, real: 500 }) });
  assert.equal((await profile(client, { mid: FRIEND })).cover, undefined);
});

Deno.test("記事本：讀取、換頁、好友的聊天用另一個編號", async () => {
  const post = {
    userInfo: { mid: ME, writerMid: ME, nickname: "我", pictureUrl: "https://profile.line-scdn.net/x" },
    postInfo: { postId: "123", likeCount: 2, liked: true, commentCount: 1, createdTime: 5, updatedTime: 6 },
    contents: { text: "看(ok)", sticonMetas: [{ S: 1, E: 5, productId: "p", sticonId: "2" }],
      media: [{ objectId: "o1", type: "PHOTO", serviceName: "myhome", obsNamespace: "h" }], stickers: [{ id: 77 }] },
  };
  const { client, seen } = setUp({
    [`${NT}/otoaccount/sync.json`]: SYNC,
    [`${NT}/post/list.json`]: ({ query }: Seen) => ({ json: { code: 0, result: query.postId ? { homeInfo: {} } : { feeds: [{ post }], scrollInfo: { postId: "123", updatedTime: 6 } } } }),
  });
  const { notes, next } = await listNotes(client, { chatId: FRIEND });
  assert.equal(seen.at(-1)?.query.homeId, HOME);
  assert.deepEqual(next, { postId: "123", updatedTime: 6 });
  const [note] = notes;
  assert.deepEqual([note.isMine, note.text, note.likes, note.liked, note.comments], [true, "看(ok)", 2, true, 1]);
  assert.equal(note.media[0].preview, "https://obs.line-scdn.net/r/myhome/h/o1/w750");
  assert.equal(note.emojis?.length, 1);
  assert.equal(note.stickers.length, 1);
  assert.deepEqual(await listNotes(client, { chatId: FRIEND, before: next }), { notes: [], next: undefined });
});

Deno.test("記事本：還沒有記事本的好友，讀取是空的，新增時才建立", async () => {
  const made = "o" + "9".repeat(32);
  const { client, seen, json } = setUp({
    [`${NT}/otoaccount/sync.json`]: SYNC,
    [`${NT}/otoaccount/create.json`]: { groupId: made },
    [`${NT}/post/create.json`]: () => ({ status: 201, json: { code: 0, result: {} } }),
  });
  assert.deepEqual(await listNotes(client, { chatId: STRANGER }), { notes: [] });
  assert.ok(seen.every(({ verb }) => verb === "GET"));
  await createNote(client, { chatId: STRANGER, text: " 哈囉 " });
  assert.deepEqual([seen.at(-1)?.verb, seen.at(-1)?.query.homeId], ["POST", made]);
  assert.equal(json(seen.length - 1).contents.text, "哈囉");
});

Deno.test("記事本：圖片先上傳，再放進記事本；不是圖片就什麼都不送", async () => {
  const dir = await Deno.makeTempDir({ dir: Deno.env.get("LINE_DATA_DIR") });
  const png = `${dir}/a.png`, text = `${dir}/b.txt`;
  await Deno.writeFile(png, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  await Deno.writeTextFile(text, "hello");
  const { client, seen, json } = setUp({ "/myhome/h/upload.nhn": () => ({ status: 201 }), [`${NT}/post/create.json`]: {} });
  await assert.rejects(createNote(client, { chatId: GROUP, paths: [png, text] }), /不是可以放進記事本的圖片/);
  assert.equal(seen.length, 0);
  await createNote(client, { chatId: GROUP, text: "", paths: [png] });
  const params = JSON.parse(atob(seen[0].headers.get("x-obs-params") ?? ""));
  assert.equal(seen[0].body.length, 7);
  assert.equal(json(1).contents.media[0].objectId, params.oid);
  await Deno.remove(dir, { recursive: true });
});

Deno.test("記事本：留言、讚、收回讚、刪除", async () => {
  const { client, seen, json } = setUp({
    [`${NT}/comment/getList.json`]: { commentList: [{ commentId: "c1", commentText: "好", createdTime: 3, userInfo: { mid: FRIEND, nickname: "明" }, contentsList: [{ categoryId: "sticker", extData: { id: 5 } }] }], nextScrollId: null },
    [`${NT}/comment/create.json`]: {}, [`${NT}/like/create.json`]: {}, [`${NT}/like/cancel.json`]: {}, [`${NT}/post/delete.json`]: {},
  });
  const at = { chatId: GROUP, noteId: "123" };
  const { comments, next } = await listComments(client, at);
  assert.deepEqual([comments[0].text, comments[0].stickers.length, next], ["好", 1, undefined]);
  await addComment(client, { ...at, text: "讚" });
  assert.deepEqual(json(1), { contentId: "123", commentText: "讚", contentsList: [] });
  await likeNote(client, { ...at, on: true });
  await likeNote(client, { ...at, on: false });
  await deleteNote(client, at);
  assert.deepEqual(seen.slice(2).map(({ path }) => path.slice(NT.length)), ["/like/create.json", "/like/cancel.json", "/post/delete.json"]);
});

Deno.test("LINE 的錯誤會說出來；憑證被拒絕時換一個再試一次", async () => {
  const refused = setUp({ [`${NT}/post/list.json`]: () => ({ json: { code: 403, message: "no permission" } }) });
  await assert.rejects(listNotes(refused.client, { chatId: GROUP }), /no permission/);
  assert.equal(refused.seen.length, 1);
  const expired = setUp({ [`${NT}/post/list.json`]: ({ headers }: Seen) => headers.get("x-line-channeltoken") === "token-1" ? { real: 401 } : { json: { code: 0, result: {} } } });
  assert.deepEqual((await listNotes(expired.client, { chatId: GROUP })).notes, []);
  assert.equal(expired.seen.length, 2);
});

Deno.test("相簿：清單、照片、下載一次就留著", async () => {
  const resource = { obsResourceId: { svc: "album", sid: "a", oid: `${crypto.randomUUID().replaceAll("-", "")}.20122508` }, resourceType: "IMAGE" };
  const file = `/r/album/a/${resource.obsResourceId.oid}`;
  const { client, seen } = setUp({
    "/ext/album/api/v6/albums": { albums: [{ albumId: "9", title: "旅行", photoCount: 1, createTime: 1, updateTime: 2, recentObsResourceInfos: [resource] }], nextCursor: "x", hasMore: false },
    "/ext/album/api/v6/albums/9/photos": { photos: [{ photoId: "4", ...resource, createUserMid: ME, shotTime: 7 }], nextCursor: "y", hasMore: true },
    [file]: () => ({ bytes: new Uint8Array([0xff, 0xd8, 0xff, 1]) }),
  });
  const { albums, next } = await listAlbums(client, { chatId: GROUP });
  assert.deepEqual([albums[0].title, albums[0].recent.length, next], ["旅行", 1, undefined]);
  assert.equal(seen[0].headers.get("x-line-chat-id"), GROUP);
  const page = await listPhotos(client, { chatId: GROUP, albumId: "9" });
  assert.deepEqual([page.photos[0].from, page.next], [ME, "y"]);
  const wanted = { chatId: GROUP, albumId: "9", ...page.photos[0] };
  const first = await getPhoto(client, wanted);
  assert.match(first.path, /album-\w+\.full\.jpg$/);
  assert.equal(seen.at(-1)?.headers.get("x-line-album"), "9");
  assert.equal(seen.at(-1)?.headers.get("x-line-mid"), GROUP);
  const asked = seen.length;
  assert.equal((await getPhoto(client, wanted)).path, first.path);
  assert.equal(seen.length, asked);
  await assert.rejects(getPhoto(client, { ...wanted, objectId: "../../etc" }), /objectId/);
  await Deno.remove(first.path);
});
