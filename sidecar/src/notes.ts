// A chat's notes (記事本): posts with text, pictures and stickers, which others can like and comment on.

import type { Client } from "@evex/linejs";
import { callHome, homeHeaders, homeOf } from "./home.ts";
import { log } from "./io.ts";
import { readUpload, type Upload } from "./media.ts";
import { myMid } from "./session.ts";
import { type EmojiItem, emojiItems, STICKER_CDN } from "./talk.ts";
import { requireDigits, requireString } from "./util.ts";

export interface Author {
  mid: string;
  name: string;
  picture?: string;
}

export interface NoteMedia {
  kind: "image" | "video";
  url: string;
  /** A smaller version, for the list. */
  preview: string;
}

export interface NoteItem {
  id: string;
  author: Author;
  isMine: boolean;
  text: string;
  emojis?: EmojiItem[];
  media: NoteMedia[];
  stickers: string[];
  location?: string;
  likes: number;
  liked: boolean;
  comments: number;
  createdTime: number;
  updatedTime: number;
}

export interface NoteComment {
  id: string;
  author: Author;
  text: string;
  stickers: string[];
  media: NoteMedia[];
  createdTime: number;
}

/** Where the next page starts. */
export interface NoteCursor {
  postId: string;
  updatedTime: number;
}

type Raw = Record<string, unknown>;
type Params = Record<string, unknown>;

const OBS_CDN = "https://obs.line-scdn.net/r";
const MAX_PICTURES = 20;
const MAX_TEXT = 10_000;
/** 讚, the first of LINE's six kinds of likes. */
const LIKE = "1003";

const record = (value: unknown): Raw => (value && typeof value === "object" ? value as Raw : {});
const list = (value: unknown): Raw[] => (Array.isArray(value) ? value.map(record) : []);

function authorOf(value: unknown): Author {
  const { mid, writerMid, nickname, pictureUrl } = record(value);
  const picture = typeof pictureUrl === "string" && /^https:\/\/[\w.-]+\.line-scdn\.net\//.test(pictureUrl)
    ? pictureUrl.replace(/\/preview$/, "") + "/preview"
    : undefined;
  return { mid: String(writerMid ?? mid ?? ""), name: String(nickname || "成員"), picture };
}

function mediaOf(value: Raw): NoteMedia[] {
  const { objectId, type } = value;
  if (typeof objectId !== "string" || !objectId) return [];
  const parts = [value.serviceName ?? "myhome", value.obsNamespace ?? "h", objectId];
  const url = `${OBS_CDN}/${parts.map((part) => encodeURIComponent(String(part))).join("/")}`;
  return [{ kind: type === "VIDEO" ? "video" : "image", url, preview: `${url}/w750` }];
}

const stickerOf = ({ id }: Raw) =>
  /^\d+$/.test(String(id ?? "")) ? [`${STICKER_CDN}/${id}/android/sticker.png`] : [];

export function noteOf(value: unknown, me: string): NoteItem | null {
  const post = record(record(value).post);
  const info = record(post.postInfo);
  const contents = record(post.contents);
  if (!info.postId) return null;
  const author = authorOf(post.userInfo);
  const text = typeof contents.text === "string" ? contents.text : "";
  const place = list(contents.locations)[0];
  return {
    id: String(info.postId),
    author,
    isMine: author.mid === me,
    text,
    emojis: emojiItems(contents.sticonMetas, text),
    media: list(contents.media).flatMap(mediaOf),
    stickers: list(contents.stickers).flatMap(stickerOf),
    location: place ? String(place.name || place.address || "位置資訊") : undefined,
    likes: Number(info.likeCount) || 0,
    liked: info.liked === true,
    comments: Number(info.commentCount) || 0,
    createdTime: Number(info.createdTime) || 0,
    updatedTime: Number(info.updatedTime) || 0,
  };
}

export async function listNotes(client: Client, params: Params): Promise<{ notes: NoteItem[]; next?: NoteCursor }> {
  const homeId = await homeOf(client, requireString(params, "chatId"));
  if (!homeId) return { notes: [] };
  const before = record(params.before);
  const answer = record(
    await callHome(client, "note", "/api/v57/post/list.json", {
      query: {
        homeId,
        sourceType: "TALKROOM",
        postId: before.postId ? requireDigits(before, "postId") : undefined,
        updatedTime: before.postId ? Number(before.updatedTime) || undefined : undefined,
      },
    }),
  );
  const me = myMid(client);
  const notes = list(answer.feeds).flatMap((feed) => noteOf(feed, me) ?? []);
  const { postId, updatedTime } = record(answer.scrollInfo);
  // LINE names a next page even after the last one, which then is empty.
  return { notes, next: notes.length && postId ? { postId: String(postId), updatedTime: Number(updatedTime) } : undefined };
}

async function requireHome(client: Client, params: Params, create = false): Promise<string> {
  const home = await homeOf(client, requireString(params, "chatId"), create);
  if (!home) throw new Error("這個聊天還沒有記事本");
  return home;
}

export async function listComments(client: Client, params: Params): Promise<{ comments: NoteComment[]; next?: string }> {
  const answer = record(
    await callHome(client, "note", "/api/v57/comment/getList.json", {
      query: {
        homeId: await requireHome(client, params),
        contentId: requireDigits(params, "noteId"),
        scrollId: typeof params.cursor === "string" ? params.cursor : undefined,
      },
    }),
  );
  const comments = list(answer.commentList).map((comment): NoteComment => {
    const extras = list(comment.contentsList);
    const of = (kind: string) => extras.filter((e) => e.categoryId === kind).map((e) => record(e.extData));
    return {
      id: String(comment.commentId ?? ""),
      author: authorOf(comment.userInfo),
      text: String(comment.commentText ?? ""),
      stickers: of("sticker").flatMap(stickerOf),
      media: of("media").flatMap(mediaOf),
      createdTime: Number(comment.createdTime) || 0,
    };
  }).sort((a, b) => a.createdTime - b.createdTime);
  // `existPrev` and `existNext` are about both directions; the scroll id leads on from here.
  const next = answer.nextScrollId;
  return { comments, next: typeof next === "string" && next ? next : undefined };
}

async function uploadPicture(client: Client, upload: Upload): Promise<string> {
  const objectId = crypto.randomUUID().replaceAll("-", "");
  const params = { name: `${objectId}.jpg`, oid: objectId, type: "image", ver: "2.0" };
  // A refusal is thrown by the app's own fetch (obs.ts).
  await client.base.fetch("https://obs.line-apps.com/myhome/h/upload.nhn", {
    method: "POST",
    headers: {
      ...await homeHeaders(client, "note"),
      "content-type": upload.mime,
      "x-obs-params": btoa(JSON.stringify(params)),
    },
    body: upload.bytes as Uint8Array<ArrayBuffer>,
  });
  return objectId;
}

export async function createNote(client: Client, params: Params): Promise<{ ok: true }> {
  const text = typeof params.text === "string" ? params.text.trim() : "";
  const paths = Array.isArray(params.paths) ? params.paths.map(String) : [];
  if (!text && !paths.length) throw new Error("記事本是空的");
  if (text.length > MAX_TEXT) throw new Error(`文字太長了，上限是 ${MAX_TEXT} 字`);
  if (paths.length > MAX_PICTURES) throw new Error(`一次最多 ${MAX_PICTURES} 張圖片`);
  // Everything is read before anything is sent.
  const uploads: Upload[] = [];
  for (const path of paths) {
    const upload = await readUpload({ path });
    if (upload.type !== "image" && upload.type !== "gif") throw new Error(`「${upload.name}」不是可以放進記事本的圖片`);
    uploads.push(upload);
  }
  const homeId = await requireHome(client, params, true);
  const media = [];
  for (const upload of uploads) {
    media.push({ objectId: await uploadPicture(client, upload), type: "PHOTO", obsFace: "[]" });
  }
  await callHome(client, "note", "/api/v57/post/create.json", {
    method: "POST",
    query: { homeId, sourceType: "TALKROOM" },
    body: {
      postInfo: { readPermission: { type: "ALL", gids: [] } },
      contents: {
        text,
        contentsStyle: {
          textStyle: { textSizeMode: "NORMAL", backgroundColor: "#FFFFFF", textAnimation: "NONE" },
          mediaStyle: { displayType: "GRID_1_A" },
        },
        stickers: [],
        locations: [],
        media,
      },
    },
  });
  log(`已新增記事本，圖片 ${media.length} 張`);
  return { ok: true };
}

export async function deleteNote(client: Client, params: Params): Promise<{ ok: true }> {
  await callHome(client, "note", "/api/v57/post/delete.json", {
    query: { homeId: await requireHome(client, params), postId: requireDigits(params, "noteId") },
  });
  return { ok: true };
}

export async function addComment(client: Client, params: Params): Promise<{ ok: true }> {
  await callHome(client, "note", "/api/v57/comment/create.json", {
    method: "POST",
    query: { homeId: await requireHome(client, params), sourceType: "TALKROOM" },
    body: {
      contentId: requireDigits(params, "noteId"),
      commentText: requireString(params, "text").slice(0, MAX_TEXT),
      contentsList: [],
    },
  });
  return { ok: true };
}

export async function likeNote(client: Client, params: Params): Promise<{ ok: true }> {
  const homeId = await requireHome(client, params);
  const contentId = requireDigits(params, "noteId");
  if (params.on === false) {
    await callHome(client, "note", "/api/v57/like/cancel.json", { query: { homeId, contentId, sourceType: "TALKROOM" } });
  } else {
    await callHome(client, "note", "/api/v57/like/create.json", {
      method: "POST",
      query: { homeId, sourceType: "TALKROOM" },
      body: { contentId, actorId: myMid(client), likeType: LIKE, sharable: false },
    });
  }
  return { ok: true };
}
