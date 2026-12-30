// The profile of a person, as the phone shows it when their picture is touched.

import type { Client } from "@evex/linejs";
import { callHome } from "./home.ts";
import { errorMessage, log } from "./io.ts";
import { myMid, pictureUrl } from "./session.ts";
import { type EmojiItem, emojisOf, mapLimit } from "./talk.ts";
import { requireString } from "./util.ts";

export interface PersonProfile {
  mid: string;
  name: string;
  /** Their own name, when this account has given them another. */
  ownName?: string;
  picture?: string;
  /** The picture in its full size. */
  fullPicture?: string;
  cover?: string;
  status?: string;
  emojis?: EmojiItem[];
  me?: boolean;
  friend?: boolean;
  blocked?: boolean;
  official?: boolean;
  /** Someone in a community, known only there: what they are in it. */
  community?: string;
}

function requireUser(params: Record<string, unknown>): string {
  const mid = requireString(params, "mid");
  if (!/^u[0-9a-f]{32}$/.test(mid)) throw new Error("參數 mid 不正確");
  return mid;
}

/** The picture behind the profile. Not everyone has one, and a profile is fine without. */
async function coverOf(client: Client, mid: string): Promise<string | undefined> {
  try {
    const cover = await callHome<
      { isDefaultCover?: boolean; coverObsInfo?: { serviceName?: string; obsNamespace?: string; objectId?: string } }
    >(client, "home", "/api/v1/home/cover.json", { query: { homeId: mid } });
    const { serviceName, obsNamespace, objectId } = cover?.coverObsInfo ?? {};
    if (cover?.isDefaultCover || !serviceName || !obsNamespace || !objectId) return undefined;
    const path = [serviceName, obsNamespace, objectId].map(encodeURIComponent).join("/");
    return `https://obs.line-scdn.net/r/${path}/w750`;
  } catch (error) {
    log("無法取得封面：", errorMessage(error));
    return undefined;
  }
}

function pictures(path: unknown): Pick<PersonProfile, "picture" | "fullPicture"> {
  const picture = pictureUrl(path);
  return { picture, fullPicture: picture?.replace(/\/preview$/, "") };
}

export async function profile(client: Client, params: Record<string, unknown>): Promise<PersonProfile> {
  const mid = requireUser(params);
  const cover = coverOf(client, mid);
  if (mid === myMid(client)) {
    const mine = await client.base.talk.getProfile();
    const status = mine.statusMessage || undefined;
    return {
      mid,
      name: mine.displayName,
      ...pictures(mine.picturePath),
      cover: await cover,
      status,
      emojis: status ? emojisOf(mine.statusMessageContentMetadata ?? {}, status) : undefined,
      me: true,
    };
  }
  const { responses } = await client.base.relation.getContactsV3({ mids: [mid] });
  const found = responses?.[0];
  const detail = found?.targetProfileDetail;
  if (!detail) throw new Error("LINE 沒有提供這個人的個人檔案");
  const given = found.friendDetail?.user?.overriddenName;
  const status = detail.statusMessage?.content || undefined;
  const userType = found.userType as unknown;
  return {
    mid,
    name: given || detail.profileName,
    ownName: given && given !== detail.profileName ? detail.profileName : undefined,
    ...pictures(detail.picturePath),
    cover: await cover,
    status,
    emojis: status ? emojisOf(detail.statusMessage.meta ?? {}, status) : undefined,
    friend: !!(found.friendDetail?.user || found.friendDetail?.bot),
    blocked: !!(found.blockDetail?.user || found.blockDetail?.bot),
    official: userType === "BOT" || userType === 2,
  };
}

/** Someone in the friend list. */
export interface Friend {
  mid: string;
  name: string;
  /** Their own name, when this account has given them another. */
  ownName?: string;
  picture?: string;
  status?: string;
  favorite?: boolean;
  official?: boolean;
}

const FRIEND_BATCH = 100;

/** Every friend and official account, without the ones hidden or blocked on the phone. */
export async function friends(client: Client): Promise<Friend[]> {
  const mids = [...new Set(await client.base.talk.getAllContactIds({ syncReason: "INTERNAL" }) ?? [])]
    .filter((mid) => /^u[0-9a-f]{32}$/.test(mid) && mid !== myMid(client));
  const batches = Array.from(
    { length: Math.ceil(mids.length / FRIEND_BATCH) },
    (_, i) => mids.slice(i * FRIEND_BATCH, (i + 1) * FRIEND_BATCH),
  );
  const replies = await mapLimit(batches, 3, (batch) => client.base.relation.getContactsV3({ mids: batch }));
  const out: Friend[] = [];
  for (const { responses } of replies) {
    for (const { targetUserMid: mid, targetProfileDetail: detail, friendDetail, blockDetail, userType } of responses ?? []) {
      const { user, bot } = friendDetail ?? {};
      if (!mid || !detail || !(user || bot) || user?.hidden || bot?.hidden || blockDetail?.user || blockDetail?.bot) continue;
      const kind = userType as unknown;
      const given = user?.overriddenName;
      out.push({
        mid,
        name: given || detail.profileName || "（沒有名字）",
        ownName: given && given !== detail.profileName ? detail.profileName : undefined,
        picture: pictureUrl(detail.picturePath),
        status: detail.statusMessage?.content?.slice(0, 100) || undefined,
        favorite: Number(user?.favoriteTime ?? bot?.favoriteTime ?? 0) > 0 || undefined,
        official: !!bot || kind === "BOT" || kind === 2 || undefined,
      });
    }
  }
  return out;
}

/** Adds someone from a group's members as a friend. */
export async function addFriend(client: Client, params: Record<string, unknown>): Promise<{ ok: true }> {
  const chatId = requireString(params, "chatId");
  await client.base.relation.addFriendByMid({
    mid: requireUser(params),
    reference: '{"screen":"groupMemberList","spec":"native"}',
    // The kind for "from a group's member list", which comes with the group.
    trackingMetaType: 5,
    trackingMetaHint: chatId,
  });
  return { ok: true };
}
