// A chat's albums (相簿): looking at them and saving their pictures.

import type { Client } from "@evex/linejs";
import { callHome, homeHeaders, homeOf } from "./home.ts";
import { getAlbumFile, type MediaFile } from "./media.ts";
import { requireDigits, requireString } from "./util.ts";

export interface AlbumObject {
  /** The picture's id in LINE's storage, and which shelf it is on. */
  objectId: string;
  shelf: string;
  video: boolean;
}

export interface AlbumItem {
  id: string;
  title: string;
  count: number;
  createdTime: number;
  updatedTime: number;
  /** The newest pictures, for the cover. */
  recent: AlbumObject[];
}

export interface AlbumPhoto extends AlbumObject {
  id: string;
  from: string;
  createdTime: number;
}

type Raw = Record<string, unknown>;
type Params = Record<string, unknown>;

const PAGE = 60;
/** Videos can be long, and the network slow. */
const DOWNLOAD_MS = 10 * 60_000;

const record = (value: unknown): Raw => (value && typeof value === "object" ? value as Raw : {});
const list = (value: unknown): Raw[] => (Array.isArray(value) ? value.map(record) : []);

function objectOf(value: Raw): AlbumObject[] {
  const { oid, sid } = record(value.obsResourceId);
  if (typeof oid !== "string" || !oid) return [];
  return [{ objectId: oid, shelf: sid === "v" ? "v" : "a", video: value.resourceType === "VIDEO" }];
}

const cursorOf = (answer: Raw) =>
  answer.hasMore === true && typeof answer.nextCursor === "string" ? answer.nextCursor : undefined;

export async function listAlbums(client: Client, params: Params): Promise<{ albums: AlbumItem[]; next?: string }> {
  const home = await homeOf(client, requireString(params, "chatId"));
  if (!home) return { albums: [] };
  const answer = record(
    await callHome(client, "album", "/api/v6/albums", {
      query: {
        cursor: typeof params.cursor === "string" ? params.cursor : "",
        pageSize: PAGE,
        orderBy: "createTimeDesc",
        include: "all",
      },
      headers: { "x-line-chat-id": home },
    }),
  );
  const albums = list(answer.albums).map((album): AlbumItem => ({
    id: String(album.albumId),
    title: String(album.title || "相簿"),
    count: Number(album.photoCount) || 0,
    createdTime: Number(album.createTime) || 0,
    updatedTime: Number(album.updateTime) || 0,
    recent: list(album.recentObsResourceInfos).flatMap(objectOf),
  }));
  return { albums, next: cursorOf(answer) };
}

export async function listPhotos(client: Client, params: Params): Promise<{ photos: AlbumPhoto[]; next?: string }> {
  const home = await homeOf(client, requireString(params, "chatId"));
  if (!home) return { photos: [] };
  const answer = record(
    await callHome(client, "album", `/api/v6/albums/${requireDigits(params, "albumId")}/photos`, {
      query: {
        cursor: typeof params.cursor === "string" ? params.cursor : "",
        pageSize: PAGE,
        orderBy: "createTimeDesc",
        include: "all",
      },
      headers: { "x-line-chat-id": home },
    }),
  );
  const photos = list(answer.photos).flatMap((photo) =>
    objectOf(photo).map((object): AlbumPhoto => ({
      ...object,
      id: String(photo.photoId),
      from: String(photo.createUserMid ?? ""),
      createdTime: Number(photo.shotTime || photo.createTime) || 0,
    }))
  );
  return { photos, next: cursorOf(answer) };
}

/** A picture or video of an album, downloaded into the cache. LINE serves albums in one size only. */
export async function getPhoto(client: Client, params: Params): Promise<MediaFile> {
  const objectId = requireString(params, "objectId");
  if (!/^[\w.-]{8,128}$/.test(objectId)) throw new Error("參數 objectId 不正確");
  const albumId = requireDigits(params, "albumId");
  const chatId = requireString(params, "chatId");
  const shelf = params.shelf === "v" ? "v" : "a";
  return await getAlbumFile(objectId, params.video === true ? "video" : "image", async () => {
    const home = await homeOf(client, chatId);
    const load = async (fresh: boolean) =>
      await client.base.fetch(`https://obs.line-apps.com/r/album/${shelf}/${objectId}`, {
        headers: { ...await homeHeaders(client, "album", fresh), "x-line-album": albumId, "x-line-mid": home ?? chatId },
        signal: AbortSignal.timeout(DOWNLOAD_MS),
      });
    let response = await load(false);
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      response = await load(true);
    }
    if (!response.ok) throw new Error(`下載失敗（HTTP ${response.status}）`);
    return new Uint8Array(await response.arrayBuffer());
  });
}

export async function savePhoto(client: Client, params: Params): Promise<{ path: string }> {
  const path = requireString(params, "path");
  const file = await getPhoto(client, params);
  await Deno.copyFile(file.path, path);
  return { path };
}
