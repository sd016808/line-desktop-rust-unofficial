// Making videos smaller before they are sent: when to offer it, the question, and the conversion
// itself, which src-tauri/src/video.rs does with Windows' own tools.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openDialog } from "./dialog";
import { el, formatSize } from "./dom";

interface VideoInfo {
  width: number;
  height: number;
  durationMs: number;
  size: number;
}

export interface Shrink {
  side: number;
  bitrate: number;
  /** Whether the video could also go as it is. */
  originalFits?: boolean;
}

const MB = 1024 * 1024;
/** The most this app sends (see sidecar/src/media.ts). */
const MAX_SEND = 200 * MB;
/** Smaller and lower videos than this go out as they are, without a question. */
const ASK_SIZE = 25 * MB;
const ASK_SIDE = 1080;
const AUDIO_BITRATE = 192_000;

const QUALITIES = [
  { side: 1080, bitrate: 5_000_000, label: "1080p（清楚）" },
  { side: 720, bitrate: 2_500_000, label: "720p（一般）" },
  { side: 480, bitrate: 1_200_000, label: "480p（最小）" },
];

const sideOf = (video: VideoInfo) => Math.min(video.width, video.height);

/** How to convert one video to a quality, or undefined if that would hardly make it smaller. */
function plan(video: VideoInfo, quality: Shrink): (Shrink & { size: number }) | undefined {
  // A video with fewer pixels needs fewer bits. It is never enlarged.
  const share = Math.min(1, sideOf(video) / quality.side) ** 2;
  const bitrate = Math.max(400_000, Math.round(quality.bitrate * share));
  const size = ((bitrate + AUDIO_BITRATE) / 8) * (video.durationMs / 1000);
  return size < video.size * 0.8 ? { side: quality.side, bitrate, size, originalFits: video.size <= MAX_SEND } : undefined;
}

/**
 * Asks how to send videos that are large. Resolves to what to do with each path (nothing for one
 * that goes as it is), to undefined when there was no need to ask, and to null on 取消.
 */
export async function askQuality(paths: string[], chatName: string): Promise<Map<string, Shrink> | null | undefined> {
  const videos = new Map<string, VideoInfo>();
  await Promise.all(
    paths.map(async (path) => {
      try {
        const info = await invoke<VideoInfo>("video_info", { path });
        if (info.width && info.height && info.durationMs) videos.set(path, info);
      } catch (e) {
        console.warn("cannot read this video, so it is sent as it is:", e);
      }
    }),
  );
  const list = [...videos.values()];
  if (!list.some((v) => v.size > ASK_SIZE || sideOf(v) > ASK_SIDE)) return undefined;

  const choices = QUALITIES.map((quality) => {
    const plans = new Map([...videos].map(([path, video]) => [path, plan(video, quality)]));
    return {
      key: String(quality.side),
      label: quality.label,
      plans,
      sizes: [...videos].map(([path, video]) => plans.get(path)?.size ?? video.size),
      useful: [...videos].some(([path, video]) => plans.get(path) && sideOf(video) >= quality.side),
    };
  }).filter((choice) => choice.useful);
  if (!choices.length) return undefined;

  const total = (sizes: number[]) => sizes.reduce((sum, size) => sum + size, 0);
  const tooBig = (sizes: number[]) => sizes.some((size) => size > MAX_SEND);
  const originalSizes = list.map((v) => v.size);
  const first = list[0];
  const rows = [
    {
      key: "original",
      label: list.length === 1 ? `原本的畫質（${first.width}×${first.height}）` : "原本的畫質",
      detail: tooBig(originalSizes) ? `${formatSize(total(originalSizes))}，超過 200 MB 傳不了` : formatSize(total(originalSizes)),
      disabled: tooBig(originalSizes),
    },
    ...choices.map(({ key, label, sizes }) => ({
      key,
      label,
      detail: tooBig(sizes) ? `約 ${formatSize(total(sizes))}，超過 200 MB 傳不了` : `約 ${formatSize(total(sizes))}`,
      disabled: tooBig(sizes),
    })),
  ];

  return new Promise((resolve) => {
    const title = list.length === 1 ? `傳送影片到「${chatName}」` : `傳送 ${list.length} 部影片到「${chatName}」`;
    const { dialog, close } = openDialog(title, "取消", () => resolve(null));
    const form = el("form", "quality-form");
    form.append(el("div", "dialog-hint", "影片比較大，要先壓縮嗎？壓縮在這台電腦上進行，原本的檔案不會變。"));

    const open = rows.filter((row) => !row.disabled);
    const last = localStorage.getItem("videoQuality");
    const chosen = open.find((row) => row.key === last) ?? open.find((row) => row.key !== "original") ?? open[0];
    for (const row of rows) {
      const line = el("label", "quality-row");
      const input = el("input");
      input.type = "radio";
      input.name = "quality";
      input.value = row.key;
      input.disabled = row.disabled;
      input.checked = row === chosen;
      line.classList.toggle("disabled", row.disabled);
      line.append(input, el("span", "quality-name", row.label), el("span", "dialog-detail", row.detail));
      form.append(line);
    }
    const send = el("button", "primary", "傳送");
    send.type = "submit";
    send.disabled = !chosen;
    form.append(send);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const key = form.querySelector<HTMLInputElement>("input:checked")?.value;
      if (!key) return;
      localStorage.setItem("videoQuality", key);
      const plans = choices.find((choice) => choice.key === key)?.plans;
      resolve(new Map([...(plans ?? [])].filter((entry): entry is [string, Shrink & { size: number }] => !!entry[1])));
      close();
    });
    dialog.append(form);
    form.querySelector<HTMLInputElement>("input:checked")?.focus();
  });
}

const watchers = new Map<string, (percent: number) => void>();
let listening: Promise<unknown> | undefined;

/** Writes a smaller copy; `forgetVideo` deletes it again. Fails with "cancelled" when stopped. */
export async function shrinkVideo(
  id: string,
  path: string,
  { side, bitrate }: Shrink,
  onProgress: (percent: number) => void,
): Promise<{ path: string; size: number }> {
  listening ??= listen<{ id: string; percent: number }>("video://progress", ({ payload }) => {
    watchers.get(payload.id)?.(payload.percent);
  });
  await listening;
  watchers.set(id, onProgress);
  try {
    return await invoke("video_shrink", { id, path, side, bitrate });
  } finally {
    watchers.delete(id);
  }
}

export const cancelVideo = (id: string) => void invoke("video_cancel", { id }).catch(() => {});
export const forgetVideo = (id: string) => void invoke("video_forget", { id }).catch(() => {});
