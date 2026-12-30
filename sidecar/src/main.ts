// Line Desktop Rust (unofficial) sidecar: the bridge between the Tauri app and LINE (through linejs).
//
// Protocol: one JSON object per line.
//   stdin   {"id": 1, "method": "chats.list", "params": {...}}
//   stdout  {"id": 1, "ok": true, "result": ...}  or  {"id": 1, "ok": false, "error": "..."}
//   stdout  {"event": "message", "data": {...}}   (pushed without a request)
// A request without an id is a notice: it gets no answer.

import { join } from "node:path";
import * as albums from "./albums.ts";
import * as calls from "./call.ts";
import { emit, errorMessage, log, send, startLogFile } from "./io.ts";
import * as media from "./media.ts";
import * as notes from "./notes.ts";
import * as people from "./people.ts";
import { dataDir } from "./paths.ts";
import * as session from "./session.ts";
import * as square from "./square.ts";
import * as stream from "./stream.ts";
import * as stickers from "./stickers.ts";
import * as talk from "./talk.ts";

type Params = Record<string, unknown>;

const inSquare = (params: Params) => square.isSquareChat(params.chatId);

const methods: Record<string, (params: Params) => unknown> = {
  "ping": () => "pong",
  "session.restore": async () => {
    // The UI has just started, so nobody is on the phone any more.
    await calls.endCalls();
    return session.restoreSession();
  },
  "login.qr": () => session.startQrLogin(),
  "logout": async () => {
    await calls.endCalls();
    const result = await session.logout();
    talk.clearCaches();
    stickers.clearStickerCaches();
    // Downloaded pictures and files are this account's: remove them with the login.
    await stream.closeStreams();
    await media.clearMedia();
    return result;
  },
  "chats.list": async () => {
    const [chats, communities] = await Promise.all([talk.listChats(), square.listChats()]);
    return [...chats, ...communities];
  },
  "chats.groups": () => talk.allGroups(),
  "chats.members": (params) => inSquare(params) ? square.chatMembers(params) : talk.chatMembers(params),
  "messages.list": (params) => inSquare(params) ? square.listMessages(params) : talk.listMessages(params),
  "messages.send": (params) => inSquare(params) ? square.sendText(params) : talk.sendText(params),
  "messages.sendSticker": (params) => inSquare(params) ? square.sendSticker(params) : talk.sendSticker(params),
  "messages.sendFile": (params) => inSquare(params) ? square.sendFile(params) : talk.sendFile(params),
  "messages.markRead": (params) => inSquare(params) ? square.markRead(params) : talk.markRead(params),
  "messages.readState": (params) => inSquare(params) ? square.readState(params) : talk.readState(params),
  "messages.react": (params) => inSquare(params) ? square.react(params) : talk.react(params),
  "messages.unsend": (params) => inSquare(params) ? square.unsend(params) : talk.unsend(params),
  "call.start": (params) => calls.startCall(session.requireClient(), params),
  "call.group": (params) => calls.groupCall(session.requireClient(), params),
  "call.answer": (params) => calls.answerCall(params),
  "call.hangup": (params) => calls.hangUp(params),
  "people.profile": (params) =>
    square.isSquareMember(params.mid) ? square.profile(params) : people.profile(session.requireClient(), params),
  "people.friends": () => people.friends(session.requireClient()),
  "people.add": (params) => people.addFriend(session.requireClient(), params),
  "notes.list": (params) => notes.listNotes(session.requireClient(), params),
  "notes.comments": (params) => notes.listComments(session.requireClient(), params),
  "notes.create": (params) => notes.createNote(session.requireClient(), params),
  "notes.delete": (params) => notes.deleteNote(session.requireClient(), params),
  "notes.comment": (params) => notes.addComment(session.requireClient(), params),
  "notes.like": (params) => notes.likeNote(session.requireClient(), params),
  "albums.list": (params) => albums.listAlbums(session.requireClient(), params),
  "albums.photos": (params) => albums.listPhotos(session.requireClient(), params),
  "albums.file": (params) => albums.getPhoto(session.requireClient(), params),
  "albums.save": (params) => albums.savePhoto(session.requireClient(), params),
  "media.get": (params) => media.getMedia(params),
  "media.read": (params) => stream.readStream(params),
  "media.save": (params) => media.saveMedia(params),
  "stickers.owned": (params) => stickers.ownedPackages(params),
  "stickers.package": (params) => stickers.packageDetail(params),
};

/** Notices: nothing is sent back, and they are not logged, since the sound comes 50 times a second. */
const notices: Record<string, (params: Params) => void> = {
  "call.audio": (params) => calls.sendSound(params),
  "chats.watch": (params) => square.watch(params),
  "shutdown": () => void shutDown(),
};

calls.setUpCalls({ me: session.myMid, lookup: talk.lookUp, deviceId: session.installationId });
session.setOperationHandler(async (client, op) => {
  if (!(await calls.handleCallOperation(client, op))) await talk.handleOperation(client, op);
});
session.setExpiredHandler(() => void calls.endCalls());

/** The app is closing: hang up first, or the other side would hear nothing and wait. */
async function shutDown(): Promise<void> {
  await calls.endCalls();
  Deno.exit(0);
}

async function handle(request: { id?: unknown; method?: unknown; params?: unknown }): Promise<void> {
  const method = typeof request.method === "string" ? request.method : "";
  const params = (request.params && typeof request.params === "object" ? request.params : {}) as Params;
  if (typeof request.id !== "number") {
    if (notices[method]) notices[method](params);
    else log("ignored request without id:", method);
    return;
  }
  const id = request.id;
  const fn = methods[method];
  if (!fn) {
    send({ id, ok: false, error: `unknown method: ${method}` });
    return;
  }
  // The UI asks these over and over.
  if (method !== "call.group" && method !== "media.read") log(`-> ${method}`);
  try {
    const result = await fn(params);
    send({ id, ok: true, result: result ?? null });
  } catch (error) {
    log(`!! ${method}: ${errorMessage(error)}`);
    send({ id, ok: false, error: errorMessage(error) });
  }
}

// A failure deep inside linejs must not take the whole bridge down.
globalThis.addEventListener("unhandledrejection", (event) => {
  event.preventDefault();
  log("unhandled rejection:", errorMessage(event.reason));
});

startLogFile(join(dataDir, "logs"));
emit("ready", { pid: Deno.pid });

function receive(line: string): void {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    log(`看不懂的請求（${line.length} 字元）`);
    return;
  }
  handle(request);
}

const decoder = new TextDecoder();
/** The pieces of a line whose end has not arrived yet: a pasted picture comes in hundreds. */
let partial: string[] = [];
for await (const chunk of Deno.stdin.readable) {
  const [first, ...rest] = decoder.decode(chunk, { stream: true }).split("\n");
  partial.push(first);
  for (const piece of rest) {
    receive(partial.join(""));
    partial = [piece];
  }
}

// stdin closed: the app has gone away.
await shutDown();
