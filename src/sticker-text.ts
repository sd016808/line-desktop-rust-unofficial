// Stickers with words of their own. There are two kinds:
//  - "name" (隨你填貼圖): one text for the whole package, set on the phone. LINE's servers keep a
//    picture of that text, which goes on top of the sticker.
//  - "message" (訊息貼圖): each sent sticker carries its own words as plain text, and every client
//    draws them itself. The package's picture of its default words shows where they belong, which
//    way they run and which colours they have.
import type { StickerInfo } from "./api";

const CDN = "https://stickershop.line-scdn.net/stickershop/v1";
/** The canvas has twice the pixels of LINE's pictures, so the words stay sharp. */
const SCALE = 2;
const FONT = '"Microsoft JhengHei UI", "Microsoft JhengHei", "Yu Gothic UI", "Segoe UI Emoji", sans-serif';

export function stickerImage(stickerId: string, animated = false): string {
  return `${CDN}/sticker/${stickerId}/android/${animated ? "sticker_animation.png" : "sticker.png"}`;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface TextStyle {
  width: number;
  height: number;
  box: Box;
  vertical: boolean;
  maxSize: number;
  fill: string;
  outline?: string;
}

function newImage(src?: string): HTMLImageElement {
  const img = document.createElement("img");
  img.alt = "貼圖";
  img.referrerPolicy = "no-referrer";
  img.draggable = false;
  if (src) img.src = src;
  return img;
}

function loaded(src: string, readable = false): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = document.createElement("img");
    img.referrerPolicy = "no-referrer";
    // Without this the pixels of a picture from another site cannot be read.
    if (readable) img.crossOrigin = "anonymous";
    img.addEventListener("load", () => resolve(img));
    img.addEventListener("error", () => reject(new Error("無法載入貼圖")));
    img.src = src;
  });
}

type Rgb = [number, number, number];

/** The most common colour among pixels, with near-equal shades counted together. */
function mainColour(pixels: Rgb[]): Rgb | undefined {
  const groups = new Map<number, { n: number; sum: Rgb }>();
  for (const [r, g, b] of pixels) {
    const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
    const group = groups.get(key) ?? { n: 0, sum: [0, 0, 0] as Rgb };
    group.n++;
    group.sum[0] += r;
    group.sum[1] += g;
    group.sum[2] += b;
    groups.set(key, group);
  }
  let best: { n: number; sum: Rgb } | undefined;
  for (const group of groups.values()) if (!best || group.n > best.n) best = group;
  if (!best) return undefined;
  const { n, sum } = best;
  return [Math.round(sum[0] / n), Math.round(sum[1] / n), Math.round(sum[2] / n)];
}

/** Reads place, direction, size and colours off the picture of a sticker's default words. */
function measure(img: HTMLImageElement): TextStyle | undefined {
  const width = img.naturalWidth;
  const height = img.naturalHeight;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context || !width || !height) return undefined;
  context.drawImage(img, 0, 0);
  const { data } = context.getImageData(0, 0, width, height);
  const alpha = (x: number, y: number) =>
    x < 0 || y < 0 || x >= width || y >= height ? 0 : data[(y * width + x) * 4 + 3];

  let left = width, top = height, right = -1, bottom = -1;
  const edge: Rgb[] = [];
  const inside: Rgb[] = [];
  const rows = new Set<number>();
  const columns = new Set<number>();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (alpha(x, y) < 128) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      rows.add(y);
      columns.add(x);
      const at = (y * width + x) * 4;
      const colour: Rgb = [data[at], data[at + 1], data[at + 2]];
      const near = Math.min(alpha(x - 1, y), alpha(x + 1, y), alpha(x, y - 1), alpha(x, y + 1));
      (near < 128 ? edge : inside).push(colour);
    }
  }
  if (right < 0) return undefined;

  const box = { x: left, y: top, w: right - left + 1, h: bottom - top + 1 };
  const vertical = box.h > box.w * 1.3;
  // The thickest line of words tells how large the letters are.
  const filled = vertical ? columns : rows;
  let line = 0;
  let run = 0;
  for (let i = 0; i <= Math.max(width, height); i++) {
    run = filled.has(i) ? run + 1 : 0;
    line = Math.max(line, run);
  }
  const maxSize = Math.min(46, Math.max(28, line));

  const fill = mainColour(inside.length ? inside : edge) ?? [60, 60, 60];
  const rim = mainColour(edge) ?? fill;
  const apart = Math.abs(rim[0] - fill[0]) + Math.abs(rim[1] - fill[1]) + Math.abs(rim[2] - fill[2]);

  // One line of default words says little about the room there is: allow for at least two.
  const room = maxSize * 2.3;
  if (vertical && box.w < room) {
    box.x -= (room - box.w) / 2;
    box.w = room;
  } else if (!vertical && box.h < room) {
    box.y -= (room - box.h) / 2;
    box.h = room;
  }
  box.x = Math.min(Math.max(box.x, 4), width - box.w - 4);
  box.y = Math.min(Math.max(box.y, 4), height - box.h - 4);
  return {
    width,
    height,
    box,
    vertical,
    maxSize,
    fill: `rgb(${fill.join()})`,
    outline: apart > 150 ? `rgb(${rim.join()})` : undefined,
  };
}

/** A sticker without its words. */
const blankImage = (sticker: StickerInfo) => `${CDN}/sticker/${sticker.stickerId}/android/base/plus/sticker.png`;
/** Its default words alone. (sticker.png is no use for them: it has **** in their place.) */
const defaultWords = (sticker: StickerInfo) =>
  `${CDN}/product/${sticker.packageId}/sticker/${sticker.stickerId}/android/overlay/plus/default/sticker.png`;

const styles = new Map<string, Promise<TextStyle | undefined>>();

function styleOf(sticker: StickerInfo): Promise<TextStyle | undefined> {
  if (!sticker.packageId) return Promise.resolve(undefined);
  let job = styles.get(sticker.stickerId);
  if (!job) {
    job = loaded(defaultWords(sticker), true).then(measure).catch(() => {
      styles.delete(sticker.stickerId); // perhaps only the network: try again next time
      return undefined;
    });
    styles.set(sticker.stickerId, job);
  }
  return job;
}

const segmenter = new Intl.Segmenter("zh-Hant", { granularity: "grapheme" });
/** What a person sees as one character, so that an emoji is never cut in half. */
const lettersOf = (text: string) => [...segmenter.segment(text)].map((s) => s.segment);

/** Marks that must not begin a line. */
const CLOSING = /^[，。、！？；：,.!?;:)）」』】》〉…～~]$/;

/** Breaks a paragraph into lines, between words where there are spaces, else between characters. */
function wrap(paragraph: string, max: number, widthOf: (text: string) => number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const letter of lettersOf(paragraph)) {
    if (!line || widthOf(line + letter) <= max) {
      line += letter;
      continue;
    }
    const space = line.lastIndexOf(" ");
    const midWord = /[\w']$/.test(line) && /^[\w']/.test(letter);
    if (letter === " ") {
      lines.push(line);
      line = "";
    } else if (midWord && space > 0) {
      lines.push(line.slice(0, space));
      line = line.slice(space + 1) + letter;
    } else if (CLOSING.test(letter) && lettersOf(line).length > 1) {
      const last = lettersOf(line).at(-1)!;
      lines.push(line.slice(0, -last.length));
      line = last + letter;
    } else {
      lines.push(line.trimEnd());
      line = letter;
    }
  }
  lines.push(line.trimEnd());
  return lines;
}

/** Marks that lie on their side when text runs downwards. */
const TURNED = /^[-–—~～…‥ー()（）「」『』【】《》〈〉\[\]]$/;

function drawText(canvas: HTMLCanvasElement, text: string, style: TextStyle): void {
  canvas.width = style.width * SCALE;
  canvas.height = style.height * SCALE;
  const context = canvas.getContext("2d");
  if (!context) return;
  context.scale(SCALE, SCALE);
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.lineJoin = "round";
  const { box, vertical } = style;
  const paragraphs = text.trim().split(/\r?\n/);
  const along = vertical ? box.h : box.w;
  const across = vertical ? box.w : box.h;

  const linesAt = (size: number, max: number) => {
    context.font = `bold ${size}px ${FONT}`;
    const widthOf = (s: string) => vertical ? lettersOf(s).length * size * 1.05 : context.measureText(s).width;
    const lines = paragraphs.flatMap((p) => wrap(p, max, widthOf));
    return { size, lines, fits: lines.length * size * 1.18 <= across && lines.every((l) => widthOf(l) <= max) };
  };
  const largest = Math.round(style.maxSize);
  let best = linesAt(6, along);
  for (let size = largest; size > 6; size--) {
    const now = linesAt(size, along);
    if (!now.fits) continue;
    // The largest letters that fit; somewhat smaller ones if that saves a line.
    if (!best.fits || best.size === 6 || now.lines.length < best.lines.length) best = now;
    if (size <= largest * 0.72 || best.lines.length <= paragraphs.length) break;
  }
  // Lines of about the same length look better than a last line with one character.
  for (let max = along * 0.95; max > along * 0.4; max -= along * 0.05) {
    const now = linesAt(best.size, max);
    if (!now.fits || now.lines.length > best.lines.length) break;
    best = now;
  }
  const { size, lines } = best;
  context.font = `bold ${size}px ${FONT}`;

  const paint = (what: (s: string, x: number, y: number) => void) => {
    lines.forEach((line, i) => {
      const offset = (i - (lines.length - 1) / 2) * size * 1.18;
      if (!vertical) {
        what(line, box.x + box.w / 2, box.y + box.h / 2 + offset);
        return;
      }
      // Downwards, and the next line goes to the left.
      const letters = lettersOf(line);
      letters.forEach((letter, n) => {
        const x = box.x + box.w / 2 - offset;
        const y = box.y + box.h / 2 + (n - (letters.length - 1) / 2) * size * 1.05;
        if (!TURNED.test(letter)) return what(letter, x, y);
        context.save();
        context.translate(x, y);
        context.rotate(Math.PI / 2);
        what(letter, 0, 0);
        context.restore();
      });
    });
  };
  if (style.outline) {
    context.strokeStyle = style.outline;
    context.lineWidth = Math.max(2, size * 0.18);
    paint((s, x, y) => context.strokeText(s, x, y));
  }
  context.fillStyle = style.fill;
  paint((s, x, y) => context.fillText(s, x, y));
}

/** For a sticker whose default words cannot be read: dark, outlined words in the upper part. */
function plainStyle(base: HTMLImageElement): TextStyle {
  const width = base.naturalWidth;
  const height = base.naturalHeight;
  return {
    width,
    height,
    box: { x: width * 0.1, y: height * 0.06, w: width * 0.8, h: height * 0.36 },
    vertical: false,
    maxSize: 34,
    fill: "#3c3c3c",
    outline: "#fff",
  };
}

export interface MessageStickerView {
  node: HTMLElement;
  setText(text: string): void;
}

/** A message sticker whose words can be changed while it is shown. */
export function messageStickerView(sticker: StickerInfo, onError?: () => void): MessageStickerView {
  const node = document.createElement("div");
  node.className = "sticker-layers";
  const base = newImage();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  node.append(base, canvas);
  if (onError) base.addEventListener("error", onError);
  const blank = blankImage(sticker);
  let latest = 0;

  const setText = (text: string) => {
    const mine = ++latest;
    if (!text.trim()) {
      Promise.all([loaded(blank), loaded(defaultWords(sticker), true)])
        .then(([, words]) => {
          if (mine !== latest) return;
          if (base.src !== blank) base.src = blank;
          canvas.width = words.naturalWidth;
          canvas.height = words.naturalHeight;
          canvas.getContext("2d")?.drawImage(words, 0, 0);
          canvas.hidden = false;
        })
        .catch(() => {
          if (mine !== latest) return;
          base.src = stickerImage(sticker.stickerId);
          canvas.hidden = true;
        });
      return;
    }
    Promise.all([loaded(blank), styleOf(sticker)])
      .then(([picture, style]) => {
        if (mine !== latest) return;
        if (base.src !== blank) base.src = blank;
        drawText(canvas, text, style ?? plainStyle(picture));
        canvas.hidden = false;
      })
      .catch(() => {
        if (mine === latest) onError?.();
      });
  };
  setText(sticker.text ?? "");
  return { node, setText };
}

/** Any sticker, with its words. Plain ones are just an <img>. */
export function stickerView(sticker: StickerInfo, animated: boolean, onError?: () => void): HTMLElement {
  if (sticker.kind === "message" && sticker.text) return messageStickerView(sticker, onError).node;

  const whole = stickerImage(sticker.stickerId, animated && !sticker.kind);
  const dir = `${CDN}/sticker/${sticker.stickerId}/android`;
  let layers: [string, string] | undefined;
  if (sticker.kind === "message" && sticker.packageId) layers = [blankImage(sticker), defaultWords(sticker)];
  else if (sticker.kind === "name" && sticker.nameText) {
    layers = [`${dir}/base/sticker.png`, `${dir}/overlay/name/${encodeURIComponent(sticker.nameText)}/sticker.png`];
  }
  if (!layers) {
    const img = newImage(whole);
    if (onError) img.addEventListener("error", onError);
    return img;
  }
  const node = document.createElement("div");
  node.className = "sticker-layers";
  const base = newImage(layers[0]);
  const words = newImage();
  // The same way as where its pixels are read, or a cached copy could not be read there.
  if (sticker.kind === "message") words.crossOrigin = "anonymous";
  words.src = layers[1];
  words.alt = "";
  const giveUp = () => {
    words.remove();
    if (base.src !== whole) base.src = whole;
    else onError?.();
  };
  base.addEventListener("error", giveUp);
  words.addEventListener("error", () => words.isConnected && giveUp());
  node.append(base, words);
  return node;
}
