// Where this app keeps its files; the Tauri app passes both folders in.

import { join } from "node:path";

/** Login, keys and the log. */
export const dataDir = Deno.env.get("LINE_DATA_DIR") || join(Deno.cwd(), ".data");
/** Downloaded pictures and files, safe to delete. */
export const cacheDir = Deno.env.get("LINE_CACHE_DIR") || join(dataDir, "cache");
