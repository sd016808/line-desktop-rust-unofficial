// The friend list: names, favourites, and who is left out.

import assert from "node:assert/strict";
import type { Client } from "@evex/linejs";
import { friends } from "../src/people.ts";

const mid = (n: number) => "u" + String(n).padStart(32, "0");
const ME = mid(1);

Deno.test("好友清單：改過的名字、最愛、官方帳號；隱藏、封鎖和不是好友的不列", async () => {
  // deno-lint-ignore no-explicit-any
  const people: Record<string, any> = {
    [mid(2)]: { userType: "USER", friendDetail: { user: { overriddenName: "老王", favoriteTime: 5 } }, name: "Wang" },
    [mid(3)]: { userType: "USER", friendDetail: { user: { hidden: true } }, name: "隱藏" },
    [mid(4)]: { userType: "USER", friendDetail: { user: {} }, blockDetail: { user: {} }, name: "封鎖" },
    [mid(5)]: { userType: "USER", friendDetail: { notFriend: {} }, name: "路人" },
    [mid(6)]: { userType: "BOT", friendDetail: { bot: {} }, blockDetail: { notBlocked: {} }, name: "某商店" },
  };
  for (let n = 10; n < 260; n++) people[mid(n)] = { userType: "USER", friendDetail: { user: {} }, name: `好友${n}` };
  const batches: number[] = [];
  const client = {
    base: {
      profile: { mid: ME },
      talk: { getAllContactIds: () => Promise.resolve([ME, ...Object.keys(people)]) },
      relation: {
        getContactsV3: ({ mids }: { mids: string[] }) => {
          batches.push(mids.length);
          return Promise.resolve({
            responses: mids.map((m) => ({ targetUserMid: m, ...people[m], targetProfileDetail: { profileName: people[m].name } })),
          });
        },
      },
    },
  } as unknown as Client;
  const list = await friends(client);
  assert.equal(list.length, 252);
  assert.ok(batches.every((size) => size <= 100));
  const { name, ownName, favorite, official } = list[0];
  assert.deepEqual({ name, ownName, favorite, official }, { name: "老王", ownName: "Wang", favorite: true, official: undefined });
  assert.equal(list.find((f) => f.name === "某商店")?.official, true);
  assert.ok(!list.some((f) => ["隱藏", "封鎖", "路人"].includes(f.name)));
});
