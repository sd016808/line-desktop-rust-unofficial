// Sticker packages this account owns, and each package's sticker list, for the sticker picker.

import { LINEStruct } from "@evex/linejs/thrift";
import { log } from "./io.ts";
import { requireClient } from "./session.ts";
import { field, listOf, requireDigits } from "./util.ts";

export interface OwnedPackage {
  packageId: string;
  name: string;
  version: number;
}

export interface PackageDetail {
  packageId: string;
  title: string;
  version: number;
  animated: boolean;
  sound: boolean;
  stickers: string[];
}

// The public sticker shop CDN: package metadata and images need no login.
const CDN = "https://stickershop.line-scdn.net/stickershop/v1";

let owned: OwnedPackage[] | null = null;
const details = new Map<string, PackageDetail>();

export function clearStickerCaches(): void {
  owned = null;
  details.clear();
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
    stickers?: Array<{ id?: unknown }>;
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
  };
  details.set(packageId, detail);
  return detail;
}
