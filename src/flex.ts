// LINE's cards: Flex messages (invitations, receipts, official accounts' cards) and image maps
// (a picture with places to click). Their content comes from strangers, so everything is built node
// by node, and only colours and lengths of the expected form reach the styles.
import { openUrl } from "@tauri-apps/plugin-opener";
import { el, errText } from "./dom";

type Node = Record<string, unknown>;

export interface CardHost {
  toast(text: string): void;
  /** Puts text in the composer, for buttons that answer with a message. */
  suggest(text: string): void;
}

const TEXT_PX: Record<string, number> = { xxs: 11, xs: 13, sm: 14, md: 16, lg: 19, xl: 22, xxl: 29, "3xl": 35, "4xl": 48, "5xl": 74 };
const IMAGE_PX: Record<string, number> = { xxs: 40, xs: 60, sm: 80, md: 100, lg: 120, xl: 140, xxl: 160, "3xl": 180, "4xl": 200, "5xl": 220 };
const SPACE_PX: Record<string, number> = { none: 0, xs: 2, sm: 4, md: 8, lg: 12, xl: 16, xxl: 20 };
const BORDER_PX: Record<string, number> = { none: 0, light: 0.5, normal: 1, medium: 2, "semi-bold": 3, bold: 4 };
const CARD_PX: Record<string, number> = { nano: 120, micro: 160, deca: 220, hecto: 241, kilo: 260, mega: 300, giga: 386 };
const JUSTIFY: Record<string, string> = {
  "flex-start": "flex-start",
  center: "center",
  "flex-end": "flex-end",
  "space-between": "space-between",
  "space-around": "space-around",
  "space-evenly": "space-evenly",
};
const PLACE: Record<string, string> = { top: "flex-start", center: "center", bottom: "flex-end", start: "flex-start", end: "flex-end" };
const MAX_DEPTH = 20;

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const isNode = (value: unknown): value is Node => !!value && typeof value === "object" && !Array.isArray(value);
const nodes = (value: unknown): Node[] => (Array.isArray(value) ? value.filter(isNode) : []);

/** A length as LINE writes it: a name from `names`, "12px" or "50%". */
export function length(value: unknown, names: Record<string, number> = {}): string | undefined {
  const text = str(value);
  if (Object.hasOwn(names, text)) return `${names[text]}px`;
  return /^-?\d{1,4}(\.\d+)?(px|%)$/.test(text) ? text : undefined;
}

export function color(value: unknown): string | undefined {
  return /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(str(value)) ? str(value) : undefined;
}

export function ratio(value: unknown, fallback: string): string {
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(str(value));
  return match && Number(match[1]) > 0 && Number(match[2]) > 0 ? `${match[1]} / ${match[2]}` : fallback;
}

/** An address a browser can open, or null for those that only work inside LINE on a phone. */
export function webAddress(uri: string): string | null {
  const app = /^line:\/\/app\/(.+)$/i.exec(uri);
  if (app) return `https://liff.line.me/${app[1]}`;
  if (/^line:\/\/ti\/p\/.+/i.test(uri)) return uri.replace(/^line:\/\//i, "https://line.me/R/");
  return /^(https?:\/\/|tel:|mailto:)/i.test(uri) ? uri : null;
}

const secureImage = (url: unknown): string | undefined => (/^https:\/\//i.test(str(url)) ? str(url) : undefined);

function open(host: CardHost, uri: string): void {
  const url = webAddress(uri);
  if (url) openUrl(url).catch((e) => host.toast(`無法開啟連結：${errText(e)}`));
  else host.toast("這個連結只能在手機的 LINE 裡開啟。");
}

function act(host: CardHost, action: Node): void {
  const { type } = action;
  if (type === "uri") {
    const other = isNode(action.altUri) ? str(action.altUri.desktop) : "";
    open(host, other || str(action.uri));
  } else if (type === "message" && str(action.text)) {
    host.suggest(str(action.text));
  } else if (type === "clipboard" && str(action.clipboardText)) {
    navigator.clipboard.writeText(str(action.clipboardText)).then(
      () => host.toast("已複製"),
      (e) => host.toast(`無法複製：${errText(e)}`),
    );
  } else {
    host.toast("這個按鈕要在手機的 LINE 裡按。");
  }
}

function clickable(node: HTMLElement, action: unknown, host: CardHost): void {
  if (!isNode(action) || !action.type) return;
  const run = (e: Event) => {
    e.stopPropagation();
    act(host, action);
  };
  node.classList.add("flex-action");
  // Where a link leads is worth seeing before following it.
  node.title = action.type === "uri" ? str(action.uri).slice(0, 300) : str(action.label);
  node.addEventListener("click", run);
  if (node instanceof HTMLButtonElement) return;
  node.tabIndex = 0;
  node.setAttribute("role", action.type === "uri" ? "link" : "button");
  node.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target === node) run(e);
  });
}

function picture(url: unknown): HTMLImageElement {
  const img = el("img");
  img.alt = "";
  img.loading = "lazy";
  img.referrerPolicy = "no-referrer";
  img.draggable = false;
  img.addEventListener("error", () => (img.style.visibility = "hidden"));
  const src = secureImage(url);
  if (src) img.src = src;
  return img;
}

function drawImage(node: Node, host: CardHost): HTMLElement {
  const box = el("div", "flex-image");
  const img = picture(node.url);
  box.style.width = node.size === "full" ? "100%" : length(node.size, IMAGE_PX) ?? `${IMAGE_PX.md}px`;
  box.style.aspectRatio = ratio(node.aspectRatio, "1 / 1");
  box.style.backgroundColor = color(node.backgroundColor) ?? "";
  img.style.objectFit = node.aspectMode === "cover" ? "cover" : "contain";
  box.append(img);
  // In a row the picture keeps its place inside the share of the row it is given.
  const holder = el("div", "flex-image-holder");
  holder.style.justifyContent = PLACE[str(node.align)] ?? "center";
  holder.style.alignItems = PLACE[str(node.gravity)] ?? "flex-start";
  holder.append(box);
  clickable(holder, node.action, host);
  return holder;
}

function textStyle(target: HTMLElement, node: Node): void {
  const { style } = target;
  const size = length(node.size, TEXT_PX);
  if (size) style.fontSize = size;
  style.color = color(node.color) ?? "";
  if (node.weight === "bold") style.fontWeight = "700";
  if (node.style === "italic") style.fontStyle = "italic";
  if (node.decoration === "underline") style.textDecoration = "underline";
  if (node.decoration === "line-through") style.textDecoration = "line-through";
}

function drawText(node: Node, host: CardHost): HTMLElement {
  const text = el("div", "flex-text");
  textStyle(text, node);
  const spans = nodes(node.contents);
  if (spans.length) {
    for (const part of spans) {
      const span = el("span", "", str(part.text));
      textStyle(span, part);
      text.append(span);
    }
  } else {
    text.textContent = str(node.text);
  }
  if (node.wrap === true) {
    text.classList.add("wrap");
    const lines = Number(node.maxLines);
    if (lines > 0) {
      text.classList.add("clamped");
      text.style.webkitLineClamp = String(Math.floor(lines));
    }
  }
  if (node.align === "center" || node.align === "end") text.style.textAlign = node.align;
  clickable(text, node.action, host);
  return text;
}

function drawButton(node: Node, host: CardHost): HTMLElement {
  const action = isNode(node.action) ? node.action : {};
  const kind = node.style === "primary" || node.style === "secondary" ? node.style : "link";
  const button = el("button", `flex-button ${kind}${node.height === "sm" ? " small" : ""}`, str(action.label));
  button.type = "button";
  const tint = color(node.color);
  if (tint) button.style[kind === "link" ? "color" : "backgroundColor"] = tint;
  clickable(button, action, host);
  return button;
}

function boxStyle(target: HTMLElement, node: Node): void {
  const { style } = target;
  const fill = isNode(node.background) ? node.background : undefined;
  const from = color(fill?.startColor), to = color(fill?.endColor);
  style.backgroundColor = color(node.backgroundColor) ?? "";
  if (fill?.type === "linearGradient" && from && to) {
    const angle = /^\d{1,3}(\.\d+)?deg$/.test(str(fill.angle)) ? str(fill.angle) : "0deg";
    const middle = color(fill.centerColor);
    const stop = middle ? `${middle} ${length(fill.centerPosition) ?? "50%"}, ` : "";
    style.backgroundImage = `linear-gradient(${angle}, ${from}, ${stop}${to})`;
  }
  const border = color(node.borderColor), width = length(node.borderWidth, BORDER_PX);
  if (width) style.border = `${width} solid ${border ?? "transparent"}`;
  style.borderRadius = length(node.cornerRadius, SPACE_PX) ?? "";
  if (node.cornerRadius) style.overflow = "hidden";
  style.padding = length(node.paddingAll, SPACE_PX) ?? "";
  const pads = { paddingTop: "paddingTop", paddingBottom: "paddingBottom", paddingStart: "paddingLeft", paddingEnd: "paddingRight" } as const;
  for (const [key, side] of Object.entries(pads) as [keyof typeof pads, (typeof pads)[keyof typeof pads]][]) {
    const pad = length(node[key], SPACE_PX);
    if (pad) style[side] = pad;
  }
  for (const key of ["width", "height", "maxWidth", "maxHeight"] as const) {
    const size = length(node[key]);
    if (size) style[key] = size;
  }
}

function drawBox(node: Node, host: CardHost, depth: number): HTMLElement {
  const box = el("div", "flex-box");
  const row = node.layout === "horizontal" || node.layout === "baseline";
  box.classList.add(row ? "row" : "column");
  if (node.layout === "baseline") box.style.alignItems = "baseline";
  else box.style.alignItems = JUSTIFY[str(node.alignItems)] ?? "";
  box.style.justifyContent = JUSTIFY[str(node.justifyContent)] ?? "";
  boxStyle(box, node);
  if (depth < MAX_DEPTH) {
    let first = true;
    for (const child of nodes(node.contents)) {
      const part = draw(child, host, depth + 1, row);
      if (!part) continue;
      place(part, child, row, first ? undefined : node.spacing);
      if (node.layout === "baseline") part.style.alignSelf = ""; // gravity has no say there
      if (child.position !== "absolute") first = false;
      box.append(part);
    }
  }
  clickable(box, node.action, host);
  return box;
}

/** How a part sits in its box: its share of the row, the gap before it, and any shift. */
function place(part: HTMLElement, node: Node, row: boolean, spacing: unknown): void {
  const { style } = part;
  const share = typeof node.flex === "number" && node.flex >= 0 ? node.flex : undefined;
  if (node.type === "filler" || node.type === "spacer") {
    if (node.type === "filler") style.flex = `${share ?? 1} 0 0px`;
  } else if (row) {
    const fixed = node.type === "icon" || node.type === "separator" || (node.type === "box" && !!length(node.width));
    if (share === 0 || (fixed && share === undefined)) style.flex = "0 0 auto";
    else style.flex = `${share ?? 1} 0 0px`;
  } else if (share) {
    style.flex = `${share} 0 auto`;
  }
  const gravity = PLACE[str(node.gravity)];
  if (gravity && (node.type === "text" || node.type === "button")) {
    // Across a row; in a column, within the height this part is given.
    if (row) style.alignSelf = gravity;
    else style.alignContent = gravity;
  }
  if (node.position === "absolute") style.position = "absolute";
  else {
    const gap = length(node.margin, SPACE_PX) ?? length(spacing, SPACE_PX);
    if (gap && spacing !== undefined || node.margin) style[row ? "marginLeft" : "marginTop"] = gap ?? "";
  }
  const sides = { offsetTop: "top", offsetBottom: "bottom", offsetStart: "left", offsetEnd: "right" } as const;
  for (const [key, side] of Object.entries(sides) as [keyof typeof sides, (typeof sides)[keyof typeof sides]][]) {
    const shift = length(node[key], SPACE_PX);
    if (shift) style[side] = shift;
  }
}

function draw(node: Node, host: CardHost, depth: number, row: boolean): HTMLElement | null {
  switch (node.type) {
    case "box":
      return drawBox(node, host, depth);
    case "text":
      return drawText(node, host);
    case "image":
      return drawImage(node, host);
    case "button":
      return drawButton(node, host);
    case "icon": {
      const img = picture(node.url);
      img.className = "flex-icon";
      img.style.height = length(node.size, TEXT_PX) ?? `${TEXT_PX.md}px`;
      img.style.aspectRatio = ratio(node.aspectRatio, "1 / 1");
      return img;
    }
    case "separator": {
      const line = el("div", `flex-separator ${row ? "upright" : ""}`);
      line.style.backgroundColor = color(node.color) ?? "";
      return line;
    }
    case "filler":
      return el("div", "flex-filler");
    case "spacer": {
      const space = el("div", "flex-filler");
      space.style.flex = `0 0 ${length(node.size, SPACE_PX) ?? "8px"}`;
      return space;
    }
    case "video":
      // The card's stand-in for places that cannot play it.
      if (isNode(node.altContent)) return draw(node.altContent, host, depth + 1, row);
      return drawImage({ ...node, url: node.previewUrl, size: "full", aspectMode: "cover", action: { type: "uri", uri: node.url } }, host);
    default:
      return null;
  }
}

function drawBubble(bubble: Node, host: CardHost): HTMLElement {
  const card = el("div", "flex-card");
  card.style.width = `${CARD_PX[str(bubble.size)] ?? CARD_PX.mega}px`;
  if (bubble.direction === "rtl") card.dir = "rtl";
  const styles = isNode(bubble.styles) ? bubble.styles : {};
  for (const name of ["header", "hero", "body", "footer"]) {
    const block = bubble[name];
    if (!isNode(block)) continue;
    const part = draw(block, host, 1, false);
    if (!part) continue;
    part.classList.add("flex-block", `flex-${name}`);
    const look = isNode(styles[name]) ? styles[name] : {};
    if (!block.backgroundColor && color(look.backgroundColor)) part.style.backgroundColor = str(look.backgroundColor);
    if (look.separator === true && card.childElementCount) {
      const line = el("div", "flex-separator");
      line.style.backgroundColor = color(look.separatorColor) ?? "";
      card.append(line);
    }
    card.append(part);
  }
  clickable(card, bubble.action, host);
  return card;
}

/** The card a FLEX message describes, or null if there is nothing in it this can show. */
export function flexCard(json: string, host: CardHost): HTMLElement | null {
  try {
    const content: unknown = JSON.parse(json);
    if (!isNode(content)) return null;
    if (content.type !== "carousel") {
      const card = drawBubble(content, host);
      return card.childElementCount ? card : null;
    }
    const strip = el("div", "flex-carousel");
    for (const bubble of nodes(content.contents)) strip.append(drawBubble(bubble, host));
    return strip.childElementCount ? strip : null;
  } catch {
    return null;
  }
}

/** A picture whose parts lead to different places (RICH messages), or null if it cannot be read. */
export function imageMap(rich: { url: string; markup: string }, alt: string, host: CardHost): HTMLElement | null {
  try {
    const markup = JSON.parse(rich.markup);
    const width = Number(markup.canvas?.width), height = Number(markup.canvas?.height);
    if (!(width > 0 && height > 0) || !secureImage(rich.url)) return null;
    const box = el("div", "image-map");
    box.style.aspectRatio = `${width} / ${height}`;
    const img = picture(`${rich.url}/1040`);
    img.alt = alt;
    img.addEventListener("error", () => box.replaceWith(el("div", "bubble placeholder-bubble", alt)));
    box.append(img);
    const scene = markup.scenes?.[markup.canvas.initialScene ?? "scene1"];
    for (const { action: name, params } of nodes(scene?.listeners) as { action?: string; params?: unknown }[]) {
      const known = markup.actions?.[name ?? ""];
      if (!Array.isArray(params) || !isNode(known)) continue;
      const details = isNode(known.params) ? known.params : {};
      const [x, y, w, h] = params.map(Number);
      if (![x, y, w, h].every(Number.isFinite)) continue;
      const spot = el("div", "image-map-spot");
      spot.style.left = `${(x / width) * 100}%`;
      spot.style.top = `${(y / height) * 100}%`;
      spot.style.width = `${(w / width) * 100}%`;
      spot.style.height = `${(h / height) * 100}%`;
      const label = str(known.text);
      clickable(
        spot,
        details.linkUri ? { type: "uri", uri: details.linkUri, label } : { type: "message", text: details.text, label },
        host,
      );
      box.append(spot);
    }
    return box;
  } catch {
    return null;
  }
}
