// Small helpers shared by the sidecar modules.

// Order matches LINE's ContentType enum, for responses that carry the number.
const CONTENT_TYPES = [
  "NONE", "IMAGE", "VIDEO", "AUDIO", "HTML", "PDF", "CALL", "STICKER", "PRESENCE", "GIFT",
  "GROUPBOARD", "APPLINK", "LINK", "CONTACT", "FILE", "LOCATION", "POSTNOTIFICATION", "RICH",
  "CHATEVENT", "MUSIC", "PAYMENT", "EXTIMAGE", "FLEX",
];

export function contentTypeName(value: unknown): string {
  if (typeof value === "number") return CONTENT_TYPES[value] ?? `TYPE_${value}`;
  return typeof value === "string" && value ? value : "NONE";
}

export function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || !value) throw new Error(`缺少參數 ${key}`);
  return value;
}

/** A numeric id (message, sticker or package id) as a string, safe to use in paths and URLs. */
export function requireDigits(params: Record<string, unknown>, key: string): string {
  const value = String(params[key] ?? "");
  if (!/^\d{1,24}$/.test(value)) throw new Error(`參數 ${key} 不正確`);
  return value;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * A field of a struct from linejs, by name, or by field number where linejs does not know the
 * struct (some replies point at struct names its definitions lack, which leaves fields numbered).
 */
export function field(value: unknown, name: string, fid: number): unknown {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string | number, unknown>;
  return record[name] ?? record[fid];
}

/** The items of a list from linejs: an array, or an object keyed 0, 1, 2… under an unknown struct. */
export function listOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value && typeof value === "object" ? Object.values(value) : [];
}

/** A 64-bit id from linejs (bigint, safe number or digit string) as a bigint. */
export function toBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^\d{1,24}$/.test(value)) return BigInt(value);
  return null;
}
