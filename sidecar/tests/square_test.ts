// Communities (社群): the list, history, news and sending, against a stand-in for LINE.

import assert from "node:assert/strict";
import type { Client } from "@evex/linejs";
import { isSquareChat, isSquareMember, squareReactions, Squares } from "../src/square.ts";

const id = (kind: string, n: number) => kind + String(n).padStart(32, "0");
const ME = id("u", 1);
const MY_MEMBER = id("p", 1);
const ANN = id("p", 2);
const BOT = id("v", 9);
const ROOM = id("m", 1);
const QUIET = id("m", 2);
const SQUARE = id("s", 1);
const msgId = (n: number) => String(600000000000000000n + BigInt(n));

// deno-lint-ignore no-explicit-any
type Any = any;

const raw = (n: number, from = ANN, fields: Any = {}, square: Any = {}) => ({
  message: { id: msgId(n), from, to: ROOM, createdTime: 1000 + n, text: `第 ${n} 則`, contentType: "NONE", ...fields },
  state: "SENT",
  ...square,
});
const received = (n: number, from = ANN, fields: Any = {}, square: Any = {}, extra: Any = {}) => ({
  type: "RECEIVE_MESSAGE",
  payload: { receiveMessage: { squareChatMid: ROOM, squareMessage: raw(n, from, fields, square), ...extra } },
});
const mark = (member: string, n: number) => ({
  type: "NOTIFIED_MARK_AS_READ",
  payload: { notifiedMarkAsRead: { squareChatMid: ROOM, sMemberMid: member, messageId: msgId(n) } },
});
const chatEvent = (mid: string, name: string, muted: boolean) => ({
  type: "NOTIFIED_CREATE_SQUARE_CHAT_MEMBER",
  payload: {
    notifiedCreateSquareChatMember: {
      chat: { squareChatMid: mid, squareMid: SQUARE, name, chatImageObsHash: "0hAbCdEfGh", state: "ALIVE" },
      chatStatus: { otherStatus: { memberCount: 3, unreadMessageCount: 0 } },
      chatMember: { squareMemberMid: MY_MEMBER, membershipState: "JOINED", notificationForMessage: !muted },
    },
  },
});

/** LINE's side: a chat's events in order (their place is their token) and this account's events. */
function setUp(events: Any[]) {
  const mine: Any[] = [
    {
      payload: {
        notifiedCreateSquareMember: { square: { mid: SQUARE, name: "登山社" }, squareMember: { squareMemberMid: MY_MEMBER } },
      },
    },
    chatEvent(ROOM, "登山社", false),
    chatEvent(QUIET, "裝備討論", true),
  ];
  const calls: [string, Any][] = [];
  const emitted: [string, Any][] = [];
  /** What the first look at a chat shows. */
  let start = 0;
  const place = (token: string) => Number(token.slice(1));
  const square = {
    fetchMyEvents: ({ syncToken }: Any) => {
      const from = syncToken ? Number(syncToken) : 0;
      return Promise.resolve({ events: mine.slice(from), syncToken: String(mine.length) });
    },
    getSquareChat: ({ squareChatMid }: Any) => {
      const last = squareChatMid === ROOM ? events.findLast((e) => e.payload.receiveMessage) : undefined;
      return Promise.resolve({
        squareChat: { name: "" },
        squareChatMember: {},
        squareChatStatus: {
          lastMessage: last?.payload.receiveMessage.squareMessage,
          otherStatus: { memberCount: 3, unreadMessageCount: squareChatMid === ROOM ? 2 : 0 },
        },
      });
    },
    fetchSquareChatEvents: (args: Any) => {
      calls.push(["events", args]);
      const at = (from: number, to: number) =>
        events.slice(from, to).map((e, i) => ({ ...e, syncToken: `t${from + i}` }));
      if (args.direction === 2) {
        const to = place(args.syncToken);
        return Promise.resolve({ events: at(Math.max(0, to - args.limit), to).reverse(), syncToken: "back" });
      }
      const from = args.syncToken ? place(args.syncToken) : start;
      const to = Math.min(events.length, from + args.limit);
      return Promise.resolve({ events: at(from, to), syncToken: `t${to}` });
    },
    getSquareMembers: ({ request }: Any) => {
      calls.push(["members", request.mids]);
      if (request.mids.some((mid: string) => !mid.startsWith("p"))) return Promise.reject(new Error("ILLEGAL_ARGUMENT"));
      return Promise.resolve({
        members: Object.fromEntries(request.mids.map((mid: string) => [mid, { squareMemberMid: mid, displayName: "小安", profileImageObsHash: "0hPicture1" }])),
      });
    },
    sendMessage: (args: Any) => {
      calls.push(["send", args]);
      return Promise.resolve({ createdSquareMessage: { message: { id: msgId(900), from: MY_MEMBER, to: ROOM, createdTime: 5000 } } });
    },
    markAsRead: (args: Any) => Promise.resolve(void calls.push(["read", args])),
    reactToMessage: (args: Any) => Promise.resolve(void calls.push(["react", args])),
  };
  let seq = 0;
  const client = { base: { square, getReqseq: () => Promise.resolve(++seq) } } as unknown as Client;
  const squares = new Squares(client, ME, (event, data) => emitted.push([event, data]), () => true);
  return { squares, mine, calls, emitted, events, startAt: (n: number) => (start = n), of: (event: string) => emitted.filter(([e]) => e === event).map(([, d]) => d) };
}

Deno.test("社群：認得聊天室和成員的代號", () => {
  assert.ok(isSquareChat(ROOM) && !isSquareChat(ME) && !isSquareChat(undefined));
  assert.ok(isSquareMember(ANN) && !isSquareMember(ME));
});

Deno.test("社群：聊天清單有名稱、未讀、最後一則訊息，關掉通知的標成靜音", async () => {
  const { squares } = setUp([received(1), received(2)]);
  await squares.start();
  const [room, other] = squares.summaries();
  assert.equal(room.type, "SQUARE");
  assert.equal(room.name, "登山社");
  assert.equal(room.community, undefined);
  assert.equal(room.unread, 2);
  assert.equal(room.lastText, "第 2 則");
  assert.equal(room.lastMessageId, msgId(2));
  assert.equal(room.picture, "https://obs.line-scdn.net/0hAbCdEfGh/preview");
  assert.equal(room.muted, undefined);
  assert.equal(other.community, "登山社");
  assert.equal(other.muted, true);
});

Deno.test("社群：訊息帶著暱稱，自己的訊息算自己的，機器人不會讓名稱查詢失敗", async () => {
  const mention = JSON.stringify({ MENTIONEES: [{ S: "0", E: "2", M: MY_MEMBER }] });
  const { squares, calls } = setUp([
    received(1),
    received(2, MY_MEMBER),
    received(3, BOT),
    received(4, ANN, { text: "@我 看這裡", contentMetadata: { MENTION: mention } }),
    received(5, ANN, { contentType: "IMAGE", text: "" }, { state: "UNSENT" }),
    received(6, ANN, {}, {}, { threadMid: id("t", 1) }),
  ]);
  const items = await squares.listMessages(ROOM, 50);
  assert.deepEqual(items.map((m) => m.id), [1, 2, 3, 4, 5].map(msgId)); // no answers from threads
  assert.equal(items[0].fromName, "小安");
  assert.equal(items[0].fromPicture, "https://obs.line-scdn.net/0hPicture1/preview");
  assert.equal(items[1].isMine, true);
  assert.equal(items[1].from, ME);
  assert.equal(items[2].fromName, "聊天機器人");
  assert.equal(items[3].mentions?.[0].mid, ME);
  assert.equal(items[4].unsent, true);
  assert.deepEqual(calls.filter(([name]) => name === "members").map(([, mids]) => mids), [[ANN]]);
});

Deno.test("社群：往前翻不重複也不漏，翻到底就停", async () => {
  const { squares, startAt } = setUp(Array.from({ length: 330 }, (_, i) => received(i + 1)));
  startAt(280);
  let items = await squares.listMessages(ROOM, 50);
  assert.equal(items.length, 50);
  for (let i = 0; i < 6; i++) items = [...await squares.listMessages(ROOM, 50, items[0].id), ...items];
  assert.deepEqual(items.map((m) => m.id), Array.from({ length: 330 }, (_, i) => msgId(i + 1)));
  await assert.rejects(squares.listMessages(ROOM, 50, msgId(999)), /重新打開/);
});

Deno.test("社群：打開時大多不是訊息，也會補足一頁", async () => {
  const { squares, startAt } = setUp([
    ...Array.from({ length: 80 }, (_, i) => received(i + 1)),
    ...Array.from({ length: 30 }, () => ({ type: "NOTIFIED_JOIN_SQUARE_CHAT", payload: {} })),
  ]);
  startAt(75);
  const items = await squares.listMessages(ROOM, 50);
  assert.ok(items.length >= 50);
  assert.equal(items.at(-1)?.id, msgId(80));
});

Deno.test("社群：已讀位置等全部讀完才回答，不算自己", async () => {
  const marks = Array.from({ length: 450 }, (_, i) => mark(id("p", 100 + i), 1));
  const { squares, of } = setUp([received(1), ...marks, mark(MY_MEMBER, 1), mark(id("p", 100), 3)]);
  await squares.listMessages(ROOM, 50);
  const { readers } = await squares.readState(ROOM);
  assert.equal(Object.keys(readers).length, 450);
  assert.equal(readers[id("p", 100)], msgId(3));
  assert.equal(of("read").length, 0);
});

Deno.test("社群：沒打開過的聊天室有新訊息，更新清單並通知一次", async () => {
  const { squares, mine, of } = setUp([received(1)]);
  await squares.start();
  const note = (n: number, unreadCount: number) => ({
    payload: { notificationMessage: { squareChatMid: ROOM, squareMessage: raw(n, ANN, { createdTime: Date.now() }), senderDisplayName: "小安", unreadCount } },
  });
  mine.push(note(5, 3));
  await squares.poll();
  assert.deepEqual(of("message").map((m) => [m.id, m.fromName, m.quiet]), [[msgId(5), "小安", undefined]]);
  assert.deepEqual(of("chat").map((c) => [c.unread, c.lastText]), [[3, "第 5 則"]]);
  mine.push(note(5, 3)); // LINE can say the same thing twice
  await squares.poll();
  assert.equal(of("message").length, 1);
});

Deno.test("社群：打開過的聊天室補上每一則新訊息、收回、反應和已讀", async () => {
  const { squares, mine, events, of } = setUp([received(1), received(2)]);
  await squares.listMessages(ROOM, 50);
  await squares.readState(ROOM);
  events.push(
    received(3, ANN, { createdTime: Date.now() }),
    received(4), // sent long ago: the computer slept
    { payload: { notifiedDestroyMessage: { squareChatMid: ROOM, messageId: msgId(1) } } },
    {
      payload: {
        notifiedUpdateMessageStatus: {
          squareChatMid: ROOM,
          messageId: msgId(2),
          messageStatus: { contents: { messageReactionStatus: { totalCount: 2, countByReactionType: { 2: 2 }, myReaction: { type: "NICE" } } } },
        },
      },
    },
    mark(ANN, 3),
  );
  mine.push({ payload: { notifiedUpdateSquareChatStatus: { squareChatMid: ROOM, statusWithoutMessage: { unreadMessageCount: 2 } } } });
  await squares.poll();
  assert.deepEqual(of("message").map((m) => [m.id, m.quiet]), [[msgId(4), true], [msgId(3), undefined]]);
  assert.deepEqual(of("unsend"), [{ chatId: ROOM, messageId: msgId(1) }]);
  assert.deepEqual(of("reactions")[0].reactions, [{ from: ME, type: "NICE" }, { from: "", type: "NICE" }]);
  assert.deepEqual(of("read"), [{ chatId: ROOM, reader: ANN, messageId: msgId(3) }]);
  assert.equal(of("chat")[0].unread, 2);
});

Deno.test("社群：在手機退出後從清單消失", async () => {
  const { squares, mine, of } = setUp([received(1)]);
  await squares.start();
  mine.push({
    payload: { notifiedUpdateSquareChatMember: { squareChatMid: ROOM, squareChatMember: { squareMemberMid: MY_MEMBER, membershipState: "LEFT" } } },
  });
  await squares.poll();
  assert.deepEqual(squares.summaries().map((c) => c.id), [QUIET]);
  assert.equal(of("chats.changed").length, 1);
  await assert.rejects(squares.listMessages(ROOM, 50), /已經退出/);
});

Deno.test("社群：傳送、回覆、已讀和反應帶對參數", async () => {
  const { squares, calls } = setUp([received(1)]);
  await squares.start();
  const item = await squares.send(ROOM, { text: "你好", contentMetadata: {} }, msgId(1));
  assert.deepEqual([item.isMine, item.from, item.text, item.replyTo, item.id], [true, ME, "你好", msgId(1), msgId(900)]);
  await squares.markRead(ROOM, msgId(900));
  await squares.react(ROOM, msgId(1), "UNDO");
  const find = (name: string) => calls.find(([n]) => n === name)?.[1];
  assert.equal(find("send").relatedMessageId, msgId(1));
  assert.equal(find("send").squareChatMid, ROOM);
  assert.deepEqual(find("read").request, { squareChatMid: ROOM, messageId: msgId(900) });
  assert.equal(find("react").request.reactionType, "UNDO");
  assert.equal(squares.summaries()[0].unread, 0);
});

Deno.test("社群：反應只有數量，沒有名字", () => {
  assert.deepEqual(squareReactions({ countByReactionType: { 2: 1, 3: 2, 4: 0 } }, ME), [
    { from: "", type: "NICE" },
    { from: "", type: "LOVE" },
    { from: "", type: "LOVE" },
  ]);
  assert.deepEqual(squareReactions({ countByReactionType: {} }, ME), []);
  assert.equal(squareReactions(undefined, ME), undefined);
});
