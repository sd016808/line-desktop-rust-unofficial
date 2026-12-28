// Sticker packages this account owns, and each package's sticker list, for the sticker picker.

import { LINEStruct } from "@evex/linejs/thrift";
import { log } from "./io.ts";
import { requireClient } from "./session.ts";
import { NAME_TEXT_ID } from "./talk.ts";
import { field, listOf, requireDigits } from "./util.ts";

export interface OwnedPackage {
  packageId: string;
  name: string;
  version: number;
  /** Stickers with words of their own; see StickerInfo. */
  kind?: "name" | "message";
  /** The package's text and LINE's id for its picture ("name"), once set on the phone. */
  plainText?: string;
  nameText?: string;
}

export interface PackageDetail {
  packageId: string;
  title: string;
  version: number;
  animated: boolean;
  sound: boolean;
  stickers: string[];
  /** What message stickers say when nothing else is typed, by sticker id. */
  defaultTexts: Record<string, string>;
}

// The public sticker shop CDN: package metadata and images need no login.
const CDN = "https://stickershop.line-scdn.net/stickershop/v1";

let owned: OwnedPackage[] | null = null;
const details = new Map<string, PackageDetail>();

export function clearStickerCaches(): void {
  owned = null;
  details.clear();
}

/** Whether a package's stickers carry words, and the text the owner gave the package. */
export function packageText(product: unknown): Pick<OwnedPackage, "kind" | "plainText" | "nameText"> {
  const summary = field(field(product, "productTypeSummary", 25), "stickerSummary", 1) as
    | { stickerResourceType?: unknown; nameTextProperty?: { plainText?: unknown; encryptedText?: unknown } }
    | undefined;
  if (summary?.stickerResourceType === "PER_STICKER_TEXT") return { kind: "message" };
  if (summary?.stickerResourceType !== "NAME_TEXT") return {};
  const { plainText, encryptedText } = summary.nameTextProperty ?? {};
  if (typeof encryptedText !== "string" || !NAME_TEXT_ID.test(encryptedText)) return { kind: "name" };
  return { kind: "name", plainText: typeof plainText === "string" ? plainText : "", nameText: encryptedText };
}

/** The account's sticker packages, newest purchase first (the order LINE returns). */
export async function ownedPackages(params: Record<string, unknown>): Promise<OwnedPackage[]> {
  if (owned && params.refresh !== true) return owned;
  const client = requireClient();
  const list: OwnedPackage[] = [];
  const seen = new Set<string>();
  let offset = 0;
  let reply: unknown;
  for (let page = 0; page < 30; page++) {
    // linejs has a ShopService for this but does not export it; this is the same call. Its
    // definitions give this reply a struct name they never define, which leaves every field
    // numbered, so the reply struct is named here instead.
    reply = await client.base.request.request<unknown>(
      LINEStruct.getOwnedProductSummaries_args({
        shopId: "stickershop",
        offset,
        limit: 100,
        locale: { language: "zh", country: "TW" },
      }),
      "getOwnedProductSummaries",
      4,
      "ProductSummaryList",
      "/TSHOP4",
    );
    const products = listOf(field(reply, "productList", 1));
    for (const product of products) {
      const packageId = String(field(product, "id", 1) ?? "");
      if (!/^\d+$/.test(packageId) || seen.has(packageId)) continue;
      seen.add(packageId);
      const name = field(product, "name", 11);
      list.push({
        packageId,
        name: typeof name === "string" ? name : "",
        version: Number(field(product, "latestVersion", 21) ?? 1) || 1,
        ...packageText(product),
      });
    }
    offset += products.length;
    if (!products.length || offset >= Number(field(reply, "totalSize", 3) ?? 0)) break;
  }
  if (!list.length) {
    // Field names only, to see what LINE sent if this ever comes back empty again.
    const keys = reply && typeof reply === "object" ? Object.keys(reply).join(",") : typeof reply;
    log(`沒有讀到任何貼圖包（回應欄位：${keys || "無"}）`);
  }
  owned = list;
  return list;
}

function pickTitle(title: unknown): string {
  if (!title || typeof title !== "object") return "";
  const t = title as Record<string, unknown>;
  for (const key of ["zh-Hant", "zh_TW", "zh-TW", "zh_Hant", "en", "ja"]) {
    if (typeof t[key] === "string" && t[key]) return t[key] as string;
  }
  const first = Object.values(t).find((v) => typeof v === "string" && v);
  return (first as string | undefined) ?? "";
}

/** A package's stickers, from its public productInfo.meta. */
export async function packageDetail(params: Record<string, unknown>): Promise<PackageDetail> {
  const packageId = requireDigits(params, "packageId");
  const cached = details.get(packageId);
  if (cached) return cached;
  const response = await fetch(`${CDN}/product/${packageId}/iphone/productInfo.meta`);
  if (!response.ok) throw new Error(`無法取得貼圖包資料（HTTP ${response.status}）`);
  const meta = await response.json() as {
    title?: unknown;
    stickers?: Array<{ id?: unknown; customPlus?: { defaultText?: unknown } }>;
    hasAnimation?: unknown;
    hasSound?: unknown;
  };
  const detail: PackageDetail = {
    packageId,
    title: pickTitle(meta.title),
    version: Number(params.version) || 1,
    animated: meta.hasAnimation === true,
    sound: meta.hasSound === true,
    stickers: (meta.stickers ?? []).map((s) => String(s?.id ?? "")).filter((id) => /^\d+$/.test(id)),
    defaultTexts: Object.fromEntries(
      (meta.stickers ?? []).flatMap((s) =>
        typeof s?.customPlus?.defaultText === "string" ? [[String(s.id), s.customPlus.defaultText]] : []
      ),
    ),
  };
  details.set(packageId, detail);
  return detail;
}
