// Owns the linejs client: QR login, restoring a saved session, listening for events, logout.

import { Client } from "@evex/linejs";
import { BaseClient, type Device } from "@evex/linejs/base";
import { FileStorage, MemoryStorage } from "@evex/linejs/storage";
import type { Operation } from "@evex-dev/linejs-types";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, emit, errorMessage, log } from "./io.ts";
import { lineFetch } from "./obs.ts";
import { dataDir } from "./paths.ts";

// Device types this app logs in as. Secondary devices only: logging in as a primary device
// (ANDROID, IOS) could sign the user's phone out. DESKTOPWIN is left out because linejs
// documents that it lacks several APIs this app calls. ANDROIDSECONDARY is what linejs's own
// QR examples use.
const DEVICES: readonly Device[] = ["ANDROIDSECONDARY", "IOSIPAD"];
const DEFAULT_DEVICE: Device = "ANDROIDSECONDARY";
// Every device type linejs knows, to sign out sessions left by older builds.
const LINEJS_DEVICES: readonly string[] = [
  "DESKTOPWIN",
  "DESKTOPMAC",
  "ANDROID",
  "ANDROIDSECONDARY",
  "IOS",
  "IOSIPAD",
  "WATCHOS",
  "WEAROS",
];
const TOKEN_KEY = "app:authToken";
const DEVICE_KEY = "app:device";

mkdirSync(dataDir, { recursive: true });
// Holds the auth token, refresh token and E2EE private keys in plain JSON: keep it private.
const storage = new FileStorage(join(dataDir, "session.json"));
const appVersion = Deno.env.get("LINE_VERSION") || undefined;

// LINE's encrypted gateway (gf.line.naver.jp/enc) has answered with an empty HTTP 404 since
// 2026-11-18 (linejs issue #280). By default linejs sends every Talk call made with a v3 token
// through it, so getProfile fails right after a QR login. The plain endpoint still works.
// LINE_LEGY_ENCRYPTED=auto restores linejs's default once LINE fixes the gateway.
function legyEncryption(): boolean | "auto" {
  const value = (Deno.env.get("LINE_LEGY_ENCRYPTED") ?? "").trim().toLowerCase();
  if (value === "auto") return "auto";
  return value === "true" || value === "on" || value === "1";
}
const legy = { encrypted: legyEncryption() };

function isDevice(value: unknown): value is Device {
  return typeof value === "string" && (DEVICES as readonly string[]).includes(value);
}

function configuredDevice(): Device {
  const wanted = (Deno.env.get("LINE_DEVICE") ?? DEFAULT_DEVICE).toUpperCase();
  if (isDevice(wanted)) return wanted;
  log(`不支援 LINE_DEVICE=${wanted}，改用 ${DEFAULT_DEVICE}`);
  return DEFAULT_DEVICE;
}

/** Best effort: signs a session out on LINE's side so it leaves the account's device list. */
async function signOut(device: string, token: string): Promise<void> {
  if (!LINEJS_DEVICES.includes(device)) return;
  try {
    const base = new BaseClient({
      device: device as Device,
      version: appVersion,
      storage: new MemoryStorage(),
      legy,
    });
    base.authToken = token;
    await base.auth.logoutZ();
    log(`已登出舊的 ${device} 工作階段`);
  } catch (error) {
    log(`無法登出舊的 ${device} 工作階段（可以在手機 LINE 的登入裝置清單手動移除）：`, errorMessage(error));
  }
}

export interface ProfileSummary {
  mid: string;
  displayName: string;
  picture?: string;
  /** The account's country, such as "TW"; some LINE rules (how long 收回 works) depend on it. */
  region?: string;
}

export interface RestoreResult {
  loggedIn: boolean;
  profile?: ProfileSummary;
  /** Restoring failed and may work on a retry (for example a network error). */
  error?: string;
  /** Something the user should know; a retry will not help. */
  notice?: string;
}

type OperationHandler = (client: Client, op: Operation) => void | Promise<void>;

let client: Client | null = null;
let listening: AbortController | null = null;
let restoring: Promise<RestoreResult> | null = null;
let loginRunning = false;
let lastQrUrl: string | null = null;
let tokenWrites: Promise<void> = Promise.resolve();
let operationHandler: OperationHandler = () => {};
let expiredHandler: () => void = () => {};

export function setOperationHandler(handler: OperationHandler): void {
  operationHandler = handler;
}

/** Called when LINE has signed this device out by itself. */
export function setExpiredHandler(handler: () => void): void {
  expiredHandler = handler;
}

export function requireClient(): Client {
  if (!client) throw new Error("尚未登入");
  return client;
}

/** Whether this login is still the one in use. */
export const isCurrent = (c: Client): boolean => client === c;

export function myMid(c: Client): string {
  const mid = c.base.profile?.mid;
  if (!mid) throw new Error("沒有取得個人資料");
  return mid;
}

const DEVICE_ID = /^[A-Za-z0-9+/]{43}=$/;
let deviceId = "";

/**
 * An id for this installation, which LINE's call servers ask for: 32 random bytes in base64. It
 * stays the same across logins, so it has a file of its own.
 */
export function installationId(): string {
  if (deviceId) return deviceId;
  const path = join(dataDir, "device-id.txt");
  try {
    deviceId = readFileSync(path, "utf-8").trim();
  } catch {
    // Not created yet.
  }
  if (!DEVICE_ID.test(deviceId)) {
    deviceId = crypto.getRandomValues(new Uint8Array(32)).toBase64();
    try {
      writeFileSync(path, deviceId);
    } catch (error) {
      log("無法儲存裝置識別碼：", errorMessage(error));
    }
  }
  return deviceId;
}

export function pictureUrl(path: unknown): string | undefined {
  if (typeof path !== "string" || !path) return undefined;
  if (/^https:\/\//.test(path)) return path;
  return `https://profile.line-scdn.net${path.startsWith("/") ? "" : "/"}${path}/preview`;
}

function profileSummary(base: BaseClient): ProfileSummary {
  const p = base.profile as
    | { mid?: string; displayName?: string; picturePath?: string; regionCode?: string }
    | undefined;
  if (!p?.mid) throw new Error("沒有取得個人資料");
  const region = typeof p.regionCode === "string" && /^[A-Za-z]{2}$/.test(p.regionCode)
    ? p.regionCode.toUpperCase()
    : undefined;
  return { mid: p.mid, displayName: p.displayName || p.mid, picture: pictureUrl(p.picturePath), region };
}

// Errors from the event stream that mean the session is gone (logged out on the phone,
// token revoked or expired) rather than a passing network problem.
const SESSION_GONE =
  /AUTHENTICATION_FAILED|NOT_AUTHORIZED|INVALID_SESSION|MUST_REFRESH|LOGGED_OUT|logged out|REVOKE/i;

function watchLog(entry: { type?: string; data?: unknown }): void {
  const type = entry?.type ?? "";
  if (!/error/i.test(type)) return;
  const data = entry.data as { error?: unknown } | undefined;
  const detail = describe(data?.error ?? data).slice(0, 500);
  log(`[linejs] ${type}: ${detail}`);
  if (client && SESSION_GONE.test(detail)) {
    stopListening();
    client = null;
    expiredHandler();
    emit("session.expired", { message: detail });
  }
}

function createBase(device: Device): BaseClient {
  const base = new BaseClient({ device, version: appVersion, storage, legy, fetch: lineFetch });
  // FileStorage keeps refresh tokens and keys but not the auth token itself.
  base.on("update:authtoken", (token: string) => {
    base.authToken = token;
    tokenWrites = tokenWrites
      .then(() => storage.set(TOKEN_KEY, token))
      .catch((error) => log("無法儲存登入憑證：", errorMessage(error)));
  });
  base.on("log", (entry: { type?: string; data?: unknown }) => watchLog(entry));
  return base;
}

function startClient(base: BaseClient): void {
  const c = new Client(base);
  client = c;
  listening = new AbortController();
  c.on("event", (op: Operation) => {
    Promise.resolve(operationHandler(c, op)).catch((error) =>
      log("處理事件失敗：", errorMessage(error))
    );
  });
  c.listen({ talk: true, square: false, signal: listening.signal });
}

function stopListening(): void {
  listening?.abort();
  listening = null;
}

export function restoreSession(): Promise<RestoreResult> {
  if (client) return Promise.resolve({ loggedIn: true, profile: profileSummary(client.base) });
  restoring ??= (async (): Promise<RestoreResult> => {
    const token = await storage.get(TOKEN_KEY);
    if (typeof token !== "string" || !token) return { loggedIn: false };
    const saved = await storage.get(DEVICE_KEY);
    if (!isDevice(saved)) {
      // Left by an older build that logged in as a device type this app no longer uses.
      await signOut(typeof saved === "string" ? saved : "", token);
      await storage.delete(TOKEN_KEY);
      await storage.delete(DEVICE_KEY);
      return { loggedIn: false, notice: "上次的登入方式已停用，請重新用 QR code 登入。" };
    }
    const base = createBase(saved);
    try {
      await base.loginProcess.login({ authToken: token });
    } catch (error) {
      // Keep the saved token: this may only be a network error. A new QR login signs it out.
      log("恢復登入失敗：", errorMessage(error));
      return { loggedIn: false, error: errorMessage(error) };
    }
    startClient(base);
    return { loggedIn: true, profile: profileSummary(base) };
  })().finally(() => {
    restoring = null;
  });
  return restoring;
}

export function startQrLogin(): { started: boolean } {
  if (client) throw new Error("已經登入了");
  if (loginRunning) {
    // A QR code is already waiting to be scanned; show it again instead of starting over.
    if (lastQrUrl) emit("login.qr", { url: lastQrUrl });
    return { started: false };
  }
  loginRunning = true;
  const device = configuredDevice();
  const base = createBase(device);
  base.on("qrcall", (url: string) => {
    lastQrUrl = url;
    emit("login.qr", { url });
  });
  base.on("pincall", (pincode: string) => emit("login.pincode", { pincode }));

  (async () => {
    try {
      // A token kept from a login that failed halfway, or from a session that no longer
      // restores: sign it out first, so it does not stay in the account's device list.
      const previous = await storage.get(TOKEN_KEY);
      if (typeof previous === "string" && previous) {
        const previousDevice = await storage.get(DEVICE_KEY);
        await signOut(typeof previousDevice === "string" ? previousDevice : device, previous);
        await storage.delete(TOKEN_KEY);
      }
      await storage.set(DEVICE_KEY, device);
      await base.loginProcess.login({ qr: true });
      await tokenWrites;
      startClient(base);
      emit("login.success", { profile: profileSummary(base) });
    } catch (error) {
      log("QR code 登入失敗：", errorMessage(error));
      // If LINE already issued a token, keep it: session.restore can then finish the login
      // without another scan, and every scan creates a new session on the account. The next
      // QR login signs it out first.
      await tokenWrites;
      const kept = await storage.get(TOKEN_KEY).catch(() => undefined);
      const resumable = typeof kept === "string" && kept.length > 0;
      emit("login.failed", { message: errorMessage(error), resumable });
    } finally {
      loginRunning = false;
      lastQrUrl = null;
    }
  })();
  return { started: true };
}

export async function logout(): Promise<{ ok: true }> {
  const c = client;
  stopListening();
  client = null;
  if (c) {
    try {
      // Removes this device from the account's logged-in devices.
      await c.base.auth.logoutZ();
    } catch (error) {
      log("伺服器端登出失敗，仍會清除本機資料：", errorMessage(error));
    }
  }
  await tokenWrites;
  await storage.clear();
  return { ok: true };
}
