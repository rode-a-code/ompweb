import { existsSync } from "fs";
import { getUsageDatabase, getUsageDbPath } from "./usage-db";

const MINUTE = 60_000;
/** How long the answer stands. */
const CACHE_MS = 10 * MINUTE;
/** The newest rows read per call, through the timestamp index: about 20 ms on 250k rows, where an aggregate over 30 days takes 1.5 s. */
const RECENT_ROWS = 20_000;
const MAX_MODELS = 12;

declare global {
  var __ompRecentModels: { keys: string[]; expiresAt: number } | undefined;
}

/**
 * `provider:model` of the models used most in the newest rows of the usage database, most used first, at most 12;
 * cached 10 min. Without a database file: empty, and none is created. Any error: empty; neither is cached.
 */
export function recentModelKeys(): string[] {
  const cached = globalThis.__ompRecentModels;
  if (cached && cached.expiresAt > Date.now()) return cached.keys;
  try {
    if (!existsSync(getUsageDbPath())) return [];
    const rows = getUsageDatabase()
      .prepare("SELECT provider, model FROM usage_records ORDER BY timestamp DESC LIMIT ?")
      .all(RECENT_ROWS) as { provider: string; model: string }[];
    // Newest first: models used equally often stay in that order.
    const uses = new Map<string, number>();
    for (const row of rows) {
      const key = `${row.provider}:${row.model}`;
      uses.set(key, (uses.get(key) ?? 0) + 1);
    }
    const keys = [...uses].sort((a, b) => b[1] - a[1]).slice(0, MAX_MODELS).map(([key]) => key);
    globalThis.__ompRecentModels = { keys, expiresAt: Date.now() + CACHE_MS };
    return keys;
  } catch {
    return [];
  }
}
