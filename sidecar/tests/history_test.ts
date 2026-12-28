// How calls read in the chat's history.

import assert from "node:assert/strict";
import { callInfo, type MessageItem, unreadCount } from "../src/talk.ts";

Deno.test("通話紀錄：接通的顯示多久，沒接通的說是誰沒接", () => {
  const says = (meta: Record<string, string>, mine: boolean) => {
    const { title, detail } = callInfo(meta, mine);
    return detail ? `${title}：${detail}` : title;
  };
  const voice = { TYPE: "A", DURATION: "0" };
  assert.equal(says({ ...voice, DURATION: "83000", RESULT: "NORMAL", CAUSE: "16" }, true), "語音通話：1:23");
  assert.equal(says({ ...voice, DURATION: "3783000", RESULT: "NORMAL" }, false), "語音通話：1:03:03");
  assert.equal(says({ ...voice, RESULT: "NORMAL" }, false), "語音通話：0:00");
  assert.equal(says({ ...voice, RESULT: "CANCELED", CAUSE: "77" }, true), "語音通話：已取消");
  assert.equal(says({ ...voice, RESULT: "CANCELED", CAUSE: "77" }, false), "語音通話：未接來電");
  assert.equal(says({ ...voice, RESULT: "NO_RESPONSE", CAUSE: "18" }, true), "語音通話：對方沒有接聽");
  assert.equal(says({ ...voice, RESULT: "NO_ANSWER" }, false), "語音通話：未接來電");
  assert.equal(says({ ...voice, RESULT: "REJECTED", CAUSE: "21" }, true), "語音通話：對方拒接");
  assert.equal(says({ ...voice, RESULT: "REJECTED", CAUSE: "21" }, false), "語音通話：已拒接");
  assert.equal(says({ TYPE: "V", DURATION: "5000", RESULT: "NORMAL" }, true), "視訊通話：0:05");
  const group = { TYPE: "G", GC_MEDIA_TYPE: "AUDIO", DURATION: "0", RESULT: "INFO" };
  assert.equal(says({ ...group, GC_EVT_TYPE: "S" }, false), "群組語音通話：開始");
  assert.equal(says({ ...group, GC_EVT_TYPE: "E", DURATION: "61000" }, false), "語音通話：1:01");
  // Anything LINE has not been seen to send is left without details rather than guessed.
  assert.equal(says({}, true), "語音通話");
});

Deno.test("未讀數：編號順序相反的訊息和接過的電話，看過就不算未讀", () => {
  const last = (id: string, call?: MessageItem["call"]) => ({ id, call }) as MessageItem;
  const [low, high] = ["600000000000000001", "600000000000000002"];
  assert.equal(unreadCount(3, low, last(high)), 3);
  // Read up to the last message shown, while the one before it has a higher id.
  assert.equal(unreadCount(1, low, last(low)), 0);
  const answered = callInfo({ TYPE: "A", RESULT: "NORMAL", DURATION: "39000" }, false);
  const missed = callInfo({ TYPE: "A", RESULT: "CANCELED", DURATION: "0" }, false);
  assert.equal(unreadCount(1, low, last(high, answered)), 0);
  assert.equal(unreadCount(3, low, last(high, answered)), 2);
  assert.equal(unreadCount(1, low, last(high, missed)), 1);
  assert.equal(unreadCount(0, low, last(high, answered)), 0);
  assert.equal(unreadCount(2, "undefined", undefined), 2);
});
