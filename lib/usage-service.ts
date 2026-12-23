import { closeSync, openSync, statSync } from "fs";
import { basename, join } from "path";
import { readModelsConfig, type ModelsFileConfig } from "./omp/models-config";
import { forEachFileLineSync, readSessionHeaderSync } from "./omp/session-files";
import { SUBAGENT_ID_RE } from "./subagent-types";
import { isRecord } from "./type-guards";
import {
  calculateCacheSavings,
  calculateUsageCost,
  clearRatesCache,
  resolveModelRates,
} from "./usage-rates";
import type { SessionHeader } from "./types";
import type {
  UsageRecord,
  UsageTimeRange,
} from "./usage-types";

/**
 * Version of the rules `parseSessionUsage` applies. Bump it whenever those
 * rules change what a transcript yields: records from other rules are never
 * reused. It is stored per synced file in usage.db — per file, not per
 * database, because several omp-web builds can share one usage.db, so a file
 * last synced by any other rule set is re-parsed — and on every in-memory
 * cache entry, since the cache lives on globalThis and outlives a dev hot
 * reload that brings in new rules.
 * v2: artifact transcripts counted; entry ids, task-summary targets and the
 * owning session's start stored.
 * v3: lines whose numbers no request can have are skipped.
 * v4: `model_usage` entries counted (compaction, title, cache warm-up...).
 */
export const USAGE_PARSER_VERSION = 4;

/** The most one request can report. A record beyond it, or with a token count that is no whole number, is a malformed
 * line. Kept out, the rows left cannot make a report's cost sums go non-finite. */
export const USAGE_RECORD_LIMITS = { tokens: 1e9, cost: 1e6 };

/** Whether every number of `record` is one a request can have. */
export function hasPlausibleNumbers(record: UsageRecord): boolean {
  const count = (value: number) => Number.isInteger(value) && value >= 0 && value <= USAGE_RECORD_LIMITS.tokens;
  return count(record.input) && count(record.output) && count(record.reasoning)
    && count(record.cacheRead) && count(record.cacheWrite) && count(record.totalTokens)
    && record.cost >= 0 && record.cost <= USAGE_RECORD_LIMITS.cost
    && Math.abs(record.cacheSavings) <= USAGE_RECORD_LIMITS.cost
    && Number.isFinite(record.timestamp) && Number.isFinite(record.sessionStarted);
}

interface SessionUsageCacheEntry {
  parserVersion: number;
  mtimeMs: number;
  size: number;
  records: UsageRecord[];
  sessionTimestamp: number;
}

export const MAX_USAGE_CACHE_ENTRIES = 2000;
export const MAX_USAGE_CACHE_BYTES = 64 * 1024 * 1024; // 64 MiB

let usageCacheApproxBytes = 0;

declare global {
  var __ompUsageCache: Map<string, SessionUsageCacheEntry> | undefined;
}

function getUsageCache(): Map<string, SessionUsageCacheEntry> {
  if (!globalThis.__ompUsageCache) {
    globalThis.__ompUsageCache = new Map();
  }
  return globalThis.__ompUsageCache;
}

function estimateUsageEntryBytes(entry: SessionUsageCacheEntry): number {
  return entry.records.length * 200 + 128;
}

function setUsageCacheEntry(filePath: string, entry: SessionUsageCacheEntry): void {
  const cache = getUsageCache();
  const existing = cache.get(filePath);
  if (existing) {
    usageCacheApproxBytes -= estimateUsageEntryBytes(existing);
  }
  const entryBytes = estimateUsageEntryBytes(entry);
  cache.set(filePath, entry);
  usageCacheApproxBytes += entryBytes;

  while (cache.size > MAX_USAGE_CACHE_ENTRIES || usageCacheApproxBytes > MAX_USAGE_CACHE_BYTES) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) break;
    const old = cache.get(oldestKey);
    if (old) usageCacheApproxBytes -= estimateUsageEntryBytes(old);
    cache.delete(oldestKey);
  }
}

/** Clear the in-memory usage cache and the model rates cached beside it (manual refresh): both keep the prices
 * `models.yml` had when they were read. */
export function invalidateUsageCache(): void {
  globalThis.__ompUsageCache?.clear();
  usageCacheApproxBytes = 0;
  clearRatesCache();
}

/**
 * Format a Date object to "YYYY-MM-DD" in local time.
 */
export function toLocalDateString(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Format a Date object to "YYYY-MM" in local time.
 */
export function toLocalMonthString(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Format date for short chart axis label: e.g. "Aug 3" or "2026-08".
 */
export function formatChartDateLabel(dateStr: string, isMonthly: boolean): string {
  if (isMonthly) {
    const parts = dateStr.split("-");
    if (parts.length >= 2) {
      const monthIdx = parseInt(parts[1], 10) - 1;
      return `${MONTH_NAMES[monthIdx] || parts[1]} ${parts[0]}`;
    }
    return dateStr;
  }
  const parts = dateStr.split("-");
  if (parts.length >= 3) {
    const monthIdx = parseInt(parts[1], 10) - 1;
    const day = parseInt(parts[2], 10);
    return `${MONTH_NAMES[monthIdx] || parts[1]} ${day}`;
  }
  return dateStr;
}

/**
 * Format full date for table display: e.g. "Aug 3, 2026".
 */
export function formatFullDateLabel(dateStr: string): string {
  const parts = dateStr.split("-");
  if (parts.length >= 3) {
    const monthIdx = parseInt(parts[1], 10) - 1;
    const day = parseInt(parts[2], 10);
    return `${MONTH_NAMES[monthIdx] || parts[1]} ${day}, ${parts[0]}`;
  }
  return dateStr;
}

/**
 * Compute timestamp range [startMs, endMs] for a given time range preset.
 */
export function computeTimeRangeBounds(
  range: UsageTimeRange = "30d",
  now: number = Date.now(),
): { startMs: number; endMs: number } {
  const nowDate = new Date(now);
  const endMs = now;

  switch (range) {
    case "today": {
      const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
      return { startMs: todayStart, endMs };
    }
    case "7d": {
      return { startMs: now - 7 * 86400 * 1000, endMs };
    }
    case "30d": {
      return { startMs: now - 30 * 86400 * 1000, endMs };
    }
    case "90d": {
      return { startMs: now - 90 * 86400 * 1000, endMs };
    }
    case "month": {
      const monthStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), 1).getTime();
      return { startMs: monthStart, endMs };
    }
    case "all": {
      return { startMs: 0, endMs };
    }
    default:
      return { startMs: now - 30 * 86400 * 1000, endMs };
  }
}

/** A transcript's usage read line by line: the rules of `parseSessionUsage` without the file read, for a reader that
 * brings the lines itself (one that resumes a growing transcript at a byte offset). What a line leaves behind (the
 * header's timestamp, the model the last `model_change` entry selected) carries over to the next line. */
export interface TranscriptUsageParser {
  /** Feeds one line without its newline. Returns whether the line is a JSON object these rules read; false for a
   * malformed or torn line and for one with nothing they read. */
  line(rawLine: string): boolean;
  /** The timestamp an entry without one of its own is recorded at. */
  readonly sessionTimestamp: number;
}

export interface TranscriptUsageSink {
  /** Each record the rules keep. `headerAt` is the timestamp of the transcript's own `session` line, null before it was
   * read or when it has none: a record older than it was copied into this file (a fork's or branch's history, a `/tan`
   * clone). */
  onRecord(record: UsageRecord, headerAt: number | null): void;
  /** Each `message` entry: its role and, for an assistant message, the number of tool calls it makes. Given only when
   * messages are counted, since it makes every message line parse. */
  onMessage?(role: unknown, toolCalls: number): void;
}

/**
 * The per-line extraction of `parseSessionUsage`, for `filePath`: the transcript read, inside the session `sessionFile`
 * owns. For a transcript in that session's artifacts directory (subagent, advisor, `/tan` clone, extension
 * sub-session) the records carry the owner's id and cwd rather than the transcript's own header, so they count toward
 * that session and project. `owner` is the owner's header; `mtimeMs` the transcript's, the time an entry without one
 * is recorded at until the header line says otherwise.
 */
export function createTranscriptUsageParser(
  filePath: string,
  sessionFile: string,
  owner: SessionHeader | null,
  mtimeMs: number,
  customModelsConfig: ModelsFileConfig | null | undefined,
  sink: TranscriptUsageSink,
): TranscriptUsageParser {
  const isArtifact = sessionFile !== filePath;
  let sessionId = owner?.id ?? basename(sessionFile, ".jsonl");
  let sessionCwd = owner?.cwd ?? "";
  let sessionTimestamp = mtimeMs;
  const ownerStarted = owner ? Date.parse(owner.timestamp) : NaN;
  let sessionStarted = Number.isFinite(ownerStarted) ? ownerStarted : mtimeMs;
  let headerAt: number | null = null;
  let activeProvider = "";
  let activeModel = "";
  const { onRecord, onMessage } = sink;

  /** The time a record of `entry` is recorded at: its message's, else the entry's, else the transcript's. */
  const timeOf = (message: Record<string, unknown> | undefined, entry: Record<string, unknown>): number => {
    if (message && typeof message.timestamp === "number" && !isNaN(message.timestamp)) return message.timestamp;
    const own = typeof entry.timestamp === "string" ? new Date(entry.timestamp).getTime() : NaN;
    return isNaN(own) ? sessionTimestamp : own;
  };

  /** One request's tokens and cost as a stored record, when it has either and its numbers are ones a request can
   * have. `summary` is given for a `task` result's summary of a subagent, which names the transcript holding that
   * subagent's own usage. */
  const request = (rawUsage: Record<string, unknown>, provider: string, model: string, timestamp: number, entryId: string | undefined, summary?: { subagentFile: string | undefined }): void => {
    const input = typeof rawUsage.input === "number" ? rawUsage.input : 0;
    const output = typeof rawUsage.output === "number" ? rawUsage.output : 0;
    const reasoning = typeof rawUsage.reasoning === "number"
      ? rawUsage.reasoning
      : typeof rawUsage.reasoningTokens === "number"
        ? rawUsage.reasoningTokens
        : typeof rawUsage.thoughtTokens === "number"
          ? rawUsage.thoughtTokens
          : 0;
    const cacheRead = typeof rawUsage.cacheRead === "number" ? rawUsage.cacheRead : 0;
    const cacheWrite = typeof rawUsage.cacheWrite === "number" ? rawUsage.cacheWrite : 0;
    const totalTokens = typeof rawUsage.totalTokens === "number" ? rawUsage.totalTokens : input + output + cacheRead + cacheWrite;

    const rates = resolveModelRates(provider, model, customModelsConfig);
    const { cost, quality } = calculateUsageCost(rawUsage, rates);
    if (totalTokens <= 0 && cost <= 0) return;
    const record: UsageRecord = {
      timestamp,
      sessionId,
      sessionCwd,
      provider,
      model,
      input,
      output,
      reasoning,
      cacheRead,
      cacheWrite,
      totalTokens,
      cost,
      cacheSavings: calculateCacheSavings(rawUsage, rates),
      costQuality: quality,
      entryId,
      ...(summary ? { subagentFile: summary.subagentFile } : {}),
      sessionStarted,
    };
    if (hasPlausibleNumbers(record)) onRecord(record, headerAt);
  };

  return {
    get sessionTimestamp() {
      return sessionTimestamp;
    },
    line(rawLine) {
      if (!rawLine || rawLine.length < 5) return false;
      if (!rawLine.includes('"usage"') && !rawLine.includes('"session"') && !rawLine.includes('"model_change"')
        && !rawLine.includes('"model_usage"') && !(onMessage && rawLine.includes('"message"'))) return false;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        return false;
      }
      if (!isRecord(parsed)) return false;

      const type = parsed.type;

      if (type === "session") {
        if (!isArtifact && typeof parsed.id === "string") sessionId = parsed.id;
        if (!isArtifact && typeof parsed.cwd === "string") sessionCwd = parsed.cwd;
        if (typeof parsed.timestamp === "string") {
          const t = new Date(parsed.timestamp).getTime();
          if (!isNaN(t)) {
            sessionTimestamp = t;
            headerAt ??= t;
            if (!isArtifact) sessionStarted = t;
          }
        }
        return true;
      }

      if (type === "model_change") {
        if (typeof parsed.provider === "string") activeProvider = parsed.provider;
        if (typeof parsed.modelId === "string") activeModel = parsed.modelId;
        if (typeof parsed.model === "string") {
          if (parsed.model.includes("/")) {
            const parts = parsed.model.split("/");
            activeProvider = parts[0];
            activeModel = parts.slice(1).join("/");
          } else {
            activeModel = parsed.model;
          }
        }
        return true;
      }

      // A request outside any message: a compaction, the session title, a cache warm-up, a subagent's label...
      if (type === "model_usage") {
        if (isRecord(parsed.usage)) {
          const model = typeof parsed.model === "string" && parsed.model ? parsed.model : activeModel || "unknown";
          const provider = typeof parsed.provider === "string" && parsed.provider ? parsed.provider
            : activeProvider || (model.includes("/") ? model.split("/")[0] : "unknown");
          request(parsed.usage, provider, model, timeOf(undefined, parsed), typeof parsed.id === "string" ? parsed.id : undefined);
        }
        return true;
      }

      if (type === "message" && isRecord(parsed.message)) {
        const msg = parsed.message;
        const role = msg.role;
        onMessage?.(role, role === "assistant" && Array.isArray(msg.content)
          ? msg.content.filter((block) => isRecord(block) && block.type === "toolCall").length
          : 0);

        if (role === "assistant") {
          const provider = (typeof msg.provider === "string" && msg.provider) ? msg.provider : (activeProvider || "unknown");
          const model = (typeof msg.model === "string" && msg.model) ? msg.model : (activeModel || "unknown");
          if (isRecord(msg.usage)) request(msg.usage, provider, model, timeOf(msg, parsed), typeof parsed.id === "string" ? parsed.id : undefined);
        } else if (role === "toolResult" && msg.toolName === "task" && isRecord(msg.details)) {
          // A subagent that keeps its own transcript in the artifacts directory
          // is counted from that transcript, so the summary names the file it
          // duplicates and counts only while no copy of it has that transcript.
          // Its entry id (task entry id + subagent id) lets copies of this
          // summary made by /tan or a branch be recognized too (both decided per
          // report, see collectUncountedUsage in usage-db.ts). Background
          // subagents never report usage here at all.
          //
          // omp writes a spawn's transcript into the artifacts directory of the
          // session that ran the `task` call — that session's own file minus
          // `.jsonl` (leaseArtifacts in omp's task/structured-subagent.ts) — which
          // is the file this result is in, not the top-level owning session. So a
          // nested spawn `Parent.Child` whose result is in `<session>/Parent.jsonl`
          // lives at `<session>/Parent/Parent.Child.jsonl`.
          const results = Array.isArray(msg.details.results) ? msg.details.results : [];
          for (const [index, res] of results.entries()) {
            if (isRecord(res) && isRecord(res.usage)) {
              const subagentFile = typeof res.id === "string" && SUBAGENT_ID_RE.test(res.id)
                ? join(filePath.slice(0, -".jsonl".length), `${res.id}.jsonl`)
                : undefined;
              const subModel = typeof res.resolvedModel === "string"
                ? res.resolvedModel
                : typeof res.model === "string"
                  ? res.model
                  : activeModel || "unknown";
              const subProvider = typeof res.provider === "string" && res.provider
                ? res.provider
                : subModel.includes("/")
                  ? subModel.split("/")[0]
                  : activeProvider || "unknown";
              request(res.usage, subProvider, subModel, timeOf(msg, parsed), typeof parsed.id === "string"
                ? `${parsed.id}#${typeof res.id === "string" ? res.id : index}`
                : undefined, { subagentFile });
            }
          }
        }
      }
      return true;
    },
  };
}

/**
 * Parse one transcript .jsonl file and extract its usage records: each
 * assistant message's, each `model_usage` entry's (compaction, title, cache
 * warm-up...) and the usage a `task` result summarizes for a subagent.
 * Uses mtime + file size cache to avoid disk reading on subsequent requests.
 *
 * `sessionFile` is the session that owns the transcript (see
 * `createTranscriptUsageParser`).
 *
 * A transcript that cannot be read to its end yields what was read, uncached.
 * With `strict` that throws instead, as does an unreadable file or owner: the
 * caller stores the result as the whole transcript.
 */
export function parseSessionUsage(
  filePath: string,
  customModelsConfig = readModelsConfig(),
  sessionFile = filePath,
  strict = false,
): UsageRecord[] {
  let stats;
  try {
    stats = statSync(filePath);
    if (!stats.isFile() || stats.size === 0) return [];
  } catch (error) {
    if (strict) throw error;
    return [];
  }

  const cache = getUsageCache();
  const cached = cache.get(filePath);
  if (cached && cached.parserVersion === USAGE_PARSER_VERSION && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return cached.records;
  }

  const isArtifact = sessionFile !== filePath;
  const owner = isArtifact ? readSessionHeaderSync(sessionFile) : null;
  // An owner that opens but has no header is malformed and its artifacts go by its file name; one that does not open throws.
  if (strict && isArtifact && !owner) closeSync(openSync(sessionFile, "r"));
  const records: UsageRecord[] = [];
  const parser = createTranscriptUsageParser(filePath, sessionFile, owner, stats.mtimeMs, customModelsConfig, {
    onRecord: (record) => { records.push(record); },
  });

  try {
    forEachFileLineSync(filePath, (rawLine) => {
      parser.line(rawLine);
    });
  } catch (error) {
    if (strict) throw error;
    // Not cached: its stamp would vouch for a transcript that was only partly read.
    return records;
  }

  setUsageCacheEntry(filePath, {
    parserVersion: USAGE_PARSER_VERSION,
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    records,
    sessionTimestamp: parser.sessionTimestamp,
  });

  return records;
}
