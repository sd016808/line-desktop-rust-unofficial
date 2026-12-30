// Sending with Letter Sealing (LINE's end-to-end encryption) where a chat can use it and without
// it where it cannot, like the official apps; and uploading files either way.

import type { Client } from "@evex/linejs";
import type { Message } from "@evex-dev/linejs-types";
import { errorMessage, log } from "./io.ts";
import { uploading } from "./obs.ts";
import { type Upload, videoDurationMs } from "./media.ts";
import { contentTypeName } from "./util.ts";

/**
 * LINE's answers when a chat cannot use Letter Sealing: the other side has no keys (some official
 * accounts: "Not support E2EE"), someone in a group has turned it off (E2EE_RETRY_PLAIN, "member
 * settings off"), or the group is too large for it.
 */
const E2EE_UNAVAILABLE =
  /Not support E2EE|E2EE_RETRY_PLAIN|E2EE_GROUP_TOO_MANY_MEMBERS|E2EE_(SENDER|RECEIVER)_(DISABLED|NOT_ALLOWED)|E2EE_PRIMARY_NOT_SUPPORT/i;
/** The group's members changed since its shared key was made; LINE wants a new key first. */
const GROUP_KEY_OUTDATED = /E2EE_RECREATE_GROUP_KEY/i;

/** Runs `sealed`, or `plain` if LINE says this chat cannot use Letter Sealing. */
export async function sealedOrPlain<T>(
  client: Client,
  chatId: string,
  sealed: () => Promise<T>,
  plain: () => Promise<T>,
): Promise<T> {
  let failure: unknown;
  try {
    return await sealed();
  } catch (error) {
    failure = error;
  }
  if (GROUP_KEY_OUTDATED.test(errorMessage(failure))) {
    log("群組成員有變動，重新建立 Letter Sealing 金鑰後再傳一次");
    try {
      await client.base.e2ee.tryRegisterE2EEGroupKey(chatId);
      return await sealed();
    } catch (error) {
      failure = error;
    }
  }
  if (!E2EE_UNAVAILABLE.test(errorMessage(failure))) throw failure;
  log("這個聊天不能用 Letter Sealing（對方沒有金鑰，或群組裡有人關掉了），改用一般傳送");
  return await plain();
}

export const CONTENT_TYPE_OF_UPLOAD = {
  image: "IMAGE",
  gif: "IMAGE",
  video: "VIDEO",
  audio: "AUDIO",
  file: "FILE",
} as const;

const FRIENDLY: readonly (readonly [RegExp, string])[] = [
  [/NOT_SUPPORT_SEND_FILE/, "這個聊天不能傳送檔案"],
  [/EXCEED_FILE_MAX_SIZE|HTTP 413/, "檔案超過 LINE 的大小上限"],
  [/EXCEED_DAILY_QUOTA/, "今天傳送的檔案量已達 LINE 的上限"],
  [/HTTP 415/, "LINE 不接受這種檔案格式"],
  [/E2EE_RETRY_ENCRYPT/, "這個聊天只接受加密傳送，這裡沒辦法加密"],
  [/NOT_A_MEMBER/, "你已經不在這個聊天裡"],
  [/HTTP 40[13]|NOT_AUTHORIZED/, "LINE 不接受目前的登入，請重新啟動 App 再試一次"],
];

function explain(error: unknown): Error {
  const raw = errorMessage(error);
  const friendly = FRIENDLY.find(([pattern]) => pattern.test(raw))?.[1];
  return friendly ? new Error(`${friendly}。${raw}`) : error instanceof Error ? error : new Error(raw);
}

/** How long to wait before each look for the message LINE makes from a plain upload. */
const LOOKUP_WAITS = [400, 1200, 2500, 5000];

/**
 * Sends a file without Letter Sealing. The upload names the chat ("reqseq" mode) and LINE creates
 * the message itself once the upload is complete, so a failed upload leaves nothing half-sent in
 * the chat. LINE does not return that message, so it is looked up among the chat's newest ones.
 */
async function uploadPlain(
  client: Client,
  me: string,
  chatId: string,
  upload: Upload,
  blob: Blob,
  waits: readonly number[],
  newest: () => Promise<Message[]>,
): Promise<Message> {
  const contentType = CONTENT_TYPE_OF_UPLOAD[upload.type];
  const started = Date.now();
  const { objId } = await client.base.obs.uploadObjTalk(
    chatId,
    upload.type,
    blob,
    undefined,
    upload.name,
    videoDurationMs(upload),
  );
  for (const wait of waits) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    // LINE has the file by now, so a failing lookup must not make it look unsent.
    const recent = await newest()
      .catch((error) => log("查不到剛傳出去的檔案：", errorMessage(error)));
    // Files are sent one at a time, so the newest match is this one. The minute of slack covers
    // a computer clock that differs from LINE's.
    const mine = (recent ?? [])
      .filter((m) =>
        m.from === me && contentTypeName(m.contentType) === contentType &&
        Number(m.createdTime) >= started - 60_000
      )
      .sort((a, b) => Number(b.createdTime) - Number(a.createdTime));
    if (mine[0]) return mine[0];
  }
  log("檔案已上傳，但還找不到 LINE 建立的訊息");
  // In this mode the uploaded object is stored under the new message's id.
  return { id: /^\d+$/.test(objId) ? objId : `sent-${Date.now()}` } as unknown as Message;
}

/** Uploads a file and sends it to a chat; resolves to the message, as far as LINE describes it. */
export async function sendUpload(
  client: Client,
  me: string,
  chatId: string,
  upload: Upload,
  waits: readonly number[] = LOOKUP_WAITS,
  progress: (sent: number, total: number) => void = () => {},
  newest: () => Promise<Message[]> = () =>
    client.base.talk.getRecentMessagesV2({ messageBoxId: chatId, messagesCount: 10 }),
): Promise<Message> {
  /** Runs one way of sending; `copies` is how many times the file goes out in it. */
  const counted = <T>(copies: number, job: () => Promise<T>) => {
    let sent = 0;
    const size = upload.bytes.length;
    return uploading.run((bytes) => {
      sent += bytes;
      // Encryption adds a few bytes.
      progress(Math.min(size, Math.floor(sent / copies)), size);
    }, job);
  };
  const blob = new Blob([upload.bytes as Uint8Array<ArrayBuffer>], { type: upload.mime });
  const plain = () => counted(1, () => uploadPlain(client, me, chatId, upload, blob, waits, newest));
  const sealed = async () => {
    // Fetches the keys first: a chat that cannot use Letter Sealing shows up here, before a large
    // file has been uploaded for nothing.
    await client.base.e2ee.encryptE2EEMessage(chatId, "?");
    // An encrypted picture goes out twice: linejs uses it as its own preview.
    const copies = upload.type === "image" || upload.type === "gif" ? 2 : 1;
    return await counted(copies, () =>
      client.base.obs.uploadMediaByE2EE({
        data: blob,
        oType: upload.type,
        to: chatId,
        filename: upload.name,
        durationMs: videoDurationMs(upload),
      }));
  };
  try {
    // linejs has no encrypted upload for the older multi-person rooms ("r…"), and communities
    // ("m…") have no encryption at all.
    return /^[rm]/.test(chatId) ? await plain() : await sealedOrPlain(client, chatId, sealed, plain);
  } catch (error) {
    throw explain(error);
  }
}
