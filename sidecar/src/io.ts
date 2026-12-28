// stdout carries the protocol (one JSON object per line); everything else goes to stderr and,
// once startLogFile() has run, to a log file, so a problem can still be looked up afterwards.

import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";

const encoder = new TextEncoder();

function writeAll(stream: { writeSync(p: Uint8Array): number }, data: Uint8Array): void {
  let rest = data;
  while (rest.length > 0) rest = rest.subarray(stream.writeSync(rest));
}

function toJson(value: unknown): string {
  // LINE uses 64-bit integers; JSON.stringify throws on bigint.
  return JSON.stringify(value, (_key, v) => {
    if (typeof v !== "bigint") return v;
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : v.toString();
  });
}

export function send(message: Record<string, unknown>): void {
  try {
    writeAll(Deno.stdout, encoder.encode(toJson(message) + "\n"));
  } catch {
    // The app closed our stdout, so nobody is listening any more.
    Deno.exit(0);
  }
}

export function emit(event: string, data: unknown = {}): void {
  send({ event, data });
}

export function describe(value: unknown): string {
  if (value instanceof Error) return errorMessage(value);
  if (typeof value === "string") return value;
  return Deno.inspect(value, { depth: 3, colors: false });
}

const LOG_LIMIT = 1024 * 1024;
let logPath: string | null = null;
let logSize = 0;

/** Keeps a copy of the log in `dir`: sidecar.log, plus sidecar.old.log once that is full. */
export function startLogFile(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "sidecar.log");
    logSize = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
    logPath = path;
  } catch (error) {
    log("無法建立記錄檔：", errorMessage(error));
  }
}

/** Hides who people are, and anything long enough to be a token or a key. */
export function redact(text: string): string {
  return text
    .replace(/\b([a-z])[0-9a-f]{28}([0-9a-f]{4})\b/g, "$1…$2")
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, (run) => `<${run.length} 字元>`);
}

function writeLogFile(line: string): void {
  if (!logPath) return;
  try {
    if (logSize > LOG_LIMIT) {
      Deno.renameSync(logPath, logPath.replace(/\.log$/, ".old.log"));
      logSize = 0;
    }
    const data = encoder.encode(`${new Date().toISOString()} ${redact(line)}\n`);
    Deno.writeFileSync(logPath, data, { append: true });
    logSize += data.length;
  } catch {
    // Disk full or the file is locked: the log is not worth stopping for.
  }
}

export function log(...parts: unknown[]): void {
  const line = parts.map(describe).join(" ");
  writeLogFile(line);
  try {
    writeAll(Deno.stderr, encoder.encode(line + "\n"));
  } catch {
    // stderr is gone as well; nothing left to report to.
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    // linejs throws InternalError(type, message); the type is often the useful part.
    const type = (error as { type?: unknown }).type;
    return typeof type === "string" && type && !error.message.includes(type)
      ? `${type}: ${error.message}`
      : error.message;
  }
  return String(error);
}

// linejs and its dependencies may print with console.*; keep that off the protocol stream.
for (const level of ["log", "info", "debug", "warn", "error", "trace"] as const) {
  console[level] = (...args: unknown[]) => log(...args);
}
