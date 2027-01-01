import { closeSync, existsSync, fstatSync, openSync, readSync, statSync, type Stats } from "fs";
import { createHash } from "crypto";
import { normalize as normalizePath } from "path";
import { getAgentDir } from "./omp/paths";
import { parseMessageOrigin, type MessageOrigin } from "./message-origin";
import { isClientMessageId } from "./client-message-ids";
import {
  buildSessionTree,
  containsBlobRef,
  CURRENT_SESSION_VERSION,
  getLeafEntryId,
  invalidateAllSessionScanCaches,
  invalidateSessionFileListCache,
  invalidateSessionScanCache,
  listAllSessionInfos,
  loadSessionFile,
  MAX_SESSION_LOAD_BYTES,
  readSessionHeaderSync,
  resolveBlobRefsInEntries,
  type OmpSessionInfo,
  type ResolveBlobOptions,
} from "./omp/session-files";
import {
  TOOL_ARG_DEFER_CHARS,
  TOOL_BODY_DEFER_PREFIX_CHARS,
  TOOL_RESULT_DEFER_CHARS,
  type AgentMessage,
  type CompactionEntry,
  type CustomMessage,
  type SessionContext,
  type SessionEntry,
  type SessionHeader,
  type SessionInfo,
  type SessionTreeNode,
  type ToolCallContent,
  type ToolResultMessage,
} from "./types";
import { normalizeToolCalls } from "./normalize";
import { isRecord } from "./type-guards";
import { readSessionGoal, type SessionGoal } from "./web-mode-state";
import { toolResultContentAsUrls } from "./media-cache";
import { taskResultRetryFailure, taskResultStructuredOutput, taskResultUsageCost } from "./task-result-details";
import type { TodoPhase } from "./pi-types";
import { projectIdentityKey, sessionPathKey } from "./paths";
import { resolveProject, type ProjectInfo } from "./worktree";
import { selectHistoryRange, type SessionHistoryCursor, type SessionHistoryPage } from "./session-sync";
import { PASSIVE_TOOL_CONTEXT } from "./chat-transcript-plan";
import { isOwnPromptMessage, sessionPromptRow, type PromptCandidate, type SessionPromptRow } from "./prompt-timeline";

export { getAgentDir };

/**
 * `header.parentSession` has two forms in omp: a session FILE PATH (branch /
 * createBranchedSession, the RPC path omp-web drives) and a bare SESSION ID
 * (SessionManager.fork, reached from the TUI /fork, `omp --fork` and /tan).
 * Resolve the path form first, then fall back to an id match, so TUI-forked
 * sessions are not rendered as unrelated roots.
 */
function matchParentSessionId(
  parentSession: string,
  pathToId: Map<string, string>,
  knownIds: Set<string>,
): string | undefined {
  const byPath = pathToId.get(sessionPathKey(parentSession));
  if (byPath) return byPath;
  return knownIds.has(parentSession) ? parentSession : undefined;
}

/** A cold list slower than this is logged in one line: durations and counts, never a path. */
const SLOW_SESSION_LIST_MS = 500;

async function loadAllSessions(): Promise<SessionInfo[]> {
  const startedAt = Date.now();
  const ompSessions: OmpSessionInfo[] = await listAllSessionInfos();
  const scannedAt = Date.now();
  const pathToId = new Map<string, string>();
  const knownIds = new Set<string>();
  for (const s of ompSessions) {
    pathToId.set(sessionPathKey(s.path), s.id);
    knownIds.add(s.id);
  }

  // Resolve each unique cwd to its project root (main repo shared by all
  // worktrees). resolveProject caches per-cwd, so this is cheap after warmup.
  // Bound concurrency: a cwd may cost a git process or a slow network read.
  const uniqueCwds = [...new Set(ompSessions.map((s) => s.cwd).filter(Boolean))];
  const projectByCwd = new Map<string, ProjectInfo>();
  const CONCURRENCY = 6;
  for (let i = 0; i < uniqueCwds.length; i += CONCURRENCY) {
    const chunk = uniqueCwds.slice(i, i + CONCURRENCY);
    await Promise.all(chunk.map(async (cwd) => {
      projectByCwd.set(cwd, await resolveProject(cwd, { allowStale: true }));
    }));
  }
  const resolvedAt = Date.now();
  if (resolvedAt - startedAt > SLOW_SESSION_LIST_MS) {
    console.warn(`[omp-web] cold session list: scan ${scannedAt - startedAt} ms, resolve ${resolvedAt - scannedAt} ms, ${ompSessions.length} sessions, ${uniqueCwds.length} cwds`);
  }

  return ompSessions.map((s) => {
    cacheSessionPath(s.id, s.path);
    const project = s.cwd ? projectByCwd.get(s.cwd) : undefined;
    return {
      path: s.path,
      id: s.id,
      cwd: s.cwd,
      // omp renamed the display field to `title`; the internal shape keeps `name`.
      name: s.title,
      created: s.created instanceof Date && !Number.isNaN(s.created.getTime())
        ? s.created.toISOString()
        : s.modified.toISOString(),
      modified: s.modified.toISOString(),
      ...(s.lastMessageAt ? { lastMessageAt: s.lastMessageAt.toISOString() } : {}),
      messageCount: s.messageCount,
      firstMessage: s.firstMessage || "(no messages)",
      parentSessionId: s.parentSessionPath
        ? matchParentSessionId(s.parentSessionPath, pathToId, knownIds)
        : undefined,
      projectRoot: project?.projectRoot ?? s.cwd,
      projectKey: projectIdentityKey(project?.projectRoot ?? s.cwd),
      ...(project?.isWorktree && project.branch ? { worktreeBranch: project.branch } : {}),
    };
  });
}

export async function listAllSessions(): Promise<SessionInfo[]> {
  const generation = globalThis.__piSessionListGeneration ?? 0;

  // Return cached result if still fresh (avoids re-scanning session files
  // and re-spawning git processes on every page load).
  if (globalThis.__piSessionListCache && Date.now() - globalThis.__piSessionListCache.ts < SESSION_LIST_CACHE_TTL_MS) {
    return globalThis.__piSessionListCache.data;
  }

  // Coalescing dedup: concurrent callers share the same in-flight promise
  // only while it belongs to the current cache generation.
  if (globalThis.__piSessionListPromise && globalThis.__piSessionListPromiseGeneration === generation) {
    return globalThis.__piSessionListPromise;
  }

  // Flipped once the watchdog below retires this scan: a hung load that
  // resolves after the slot moved on must not overwrite fresher cache data.
  let retired = false;
  const loadPromise = loadAllSessions().then((data) => {
    // An invalidation may happen while the scan is in flight. Do not let that
    // older result repopulate the cache after a session mutation.
    if ((globalThis.__piSessionListGeneration ?? 0) === generation && !retired) {
      globalThis.__piSessionListCache = { data, ts: Date.now() };
    }
    return data;
  });
  const trackedPromise = loadPromise.finally(() => {
    if (globalThis.__piSessionListPromise === trackedPromise) {
      globalThis.__piSessionListPromise = undefined;
      globalThis.__piSessionListPromiseGeneration = undefined;
    }
  });
  // A load that never settles (a stuck sync syscall, a hung git spawn that
  // slipped past its timeout) must not be handed to every future caller
  // forever — the coalescing slot would pin the wedge until process restart.
  // Drop the slot after a generous deadline; the cache stays unset, so the
  // next request starts a fresh scan.
  const watchdog = setTimeout(() => {
    if (globalThis.__piSessionListPromise === trackedPromise) {
      globalThis.__piSessionListPromise = undefined;
      globalThis.__piSessionListPromiseGeneration = undefined;
      retired = true;
    }
  }, SESSION_LIST_LOAD_DEADLINE_MS);
  watchdog.unref?.();

  globalThis.__piSessionListPromise = trackedPromise;
  globalThis.__piSessionListPromiseGeneration = generation;
  watchdog.unref?.();

  globalThis.__piSessionListPromise = trackedPromise;
  globalThis.__piSessionListPromiseGeneration = generation;
  return trackedPromise;
}

// ============================================================================
// Session path caches, stored in globalThis for hot-reload safety.
// ============================================================================
declare global {
  var __piSessionPathCache: Map<string, string> | undefined;
  var __piPathToSessionIdCache: Map<string, string> | undefined;
  var __piSessionListPromise: Promise<SessionInfo[]> | undefined;
  var __piSessionListPromiseGeneration: number | undefined;
  var __piSessionListGeneration: number | undefined;
  var __piSessionListCache: { data: SessionInfo[]; ts: number } | undefined;
}

const SESSION_LIST_CACHE_TTL_MS = 30_000;
/** Beyond this, an unsettled in-flight list load stops being coalesced. */
const SESSION_LIST_LOAD_DEADLINE_MS = 60_000;

/** Invalidate the session LIST metadata (30s TTL result + generation gate)
 * and the directory-walk cache, but leave per-session parse caches intact.
 * Use this when a session changed but you know which one: call
 * invalidateSessionEntriesCache(path) for the specific file instead of paying
 * for a full parse-cache flush. */
export function invalidateSessionListMeta(): void {
  globalThis.__piSessionListGeneration = (globalThis.__piSessionListGeneration ?? 0) + 1;
  globalThis.__piSessionListCache = undefined;
  // The session-file walk cache keys on the sessions-root mtime, which does
  // not change when a file is added inside an existing project subdirectory
  // (Windows/NTFS). Clear it too so new sessions appear immediately.
  invalidateSessionFileListCache();
}

export function invalidateSessionListCache(): void {
  invalidateSessionListMeta();
  // Drop cached entry parses so a mutation preserving size+mtime (rare) can
  // never serve stale entries; the (size, mtimeMs) key already invalidates
  // the common case, this closes the remaining window.
  globalThis.__ompSessionEntriesCache?.clear();
  globalThis.__ompSessionHistoryIndexes?.clear();
  // Unknown-source changes (full-flush fallback) have no known path to target
  // with invalidateSessionEntriesCache: clear every per-file SCAN memo too, or
  // an unknown same-size + same-mtime rewrite would keep serving the OLD list
  // summary (stale title/parent) from __ompSessionScanCache.
  invalidateAllSessionScanCaches();
}

/** How much of the session caches a change invalidates. */
export type SessionCacheScope =
  /** One known session file changed: the list metadata and that file's parse caches. */
  | { scope: "file"; file: string }
  /** Only the list metadata: a channel that has not named its session file yet. Its scan memo keys on size and mtime,
   * so the next list reads the file's new window anyway. */
  | { scope: "list" }
  /** Every cache: a file appeared, moved or went away, or the changed file is unknown. */
  | { scope: "all" };

export function invalidateSessions(scope: SessionCacheScope): void {
  if (scope.scope === "all") return invalidateSessionListCache();
  invalidateSessionListMeta();
  if (scope.scope === "file") invalidateSessionEntriesCache(scope.file);
}

/** Invalidate session-list metadata plus ONLY the given file's parse caches
 * when the path is known; without a path, fall back to the full flush (list
 * + every session's parse caches). This is the shared entry point for code
 * that edits a session and knows which file it touched — a busy session must
 * not force unrelated open sessions to re-parse their transcripts. */
export function invalidateSessionCaches(filePath?: string): void {
  invalidateSessions(filePath ? { scope: "file", file: filePath } : { scope: "all" });
}

/** Invalidate ONLY the per-session caches for one session file (full-entry
 * parse + list scan window). Callers that know exactly which session changed
 * (live RPC events carrying the session file path, the file watcher with a
 * concrete filename) use this instead of invalidateSessionListCache() so
 * unrelated sessions keep their parsed-entry cache — a single busy session no
 * longer forces every other open session to re-parse multi-MB transcripts.
 * The key is normalized with sessionPathKey so Windows case/spacing variants
 * still hit the same entry. The history index stays: every read proves the file only grew (inode, size, times and a
 * tail hash) and indexes the file whole again at any doubt, so dropping it here would only cost the next read a full
 * parse after every append. The full flush (invalidateSessionListCache) clears it with everything else. */
export function invalidateSessionEntriesCache(filePath: string): void {
  globalThis.__ompSessionEntriesCache?.delete(sessionPathKey(filePath));
  invalidateSessionScanCache(filePath);
}

function getPathCache(): Map<string, string> {
  if (!globalThis.__piSessionPathCache) globalThis.__piSessionPathCache = new Map();
  return globalThis.__piSessionPathCache;
}

function getPathToIdCache(): Map<string, string> {
  if (!globalThis.__piPathToSessionIdCache) globalThis.__piPathToSessionIdCache = new Map();
  return globalThis.__piPathToSessionIdCache;
}

export async function resolveSessionPath(sessionId: string): Promise<string | null> {
  const cached = getPathCache().get(sessionId);
  if (cached) {
    if (existsSync(cached)) return cached;
    // A deleted session must never resolve: callers spawn omp with --resume
    // against the path, and omp silently creates a NEW session when the file
    // is gone. Drop the dead entry directly; the list cache stays valid, so
    // repeated 404 polls for the same id do not force a full rescan each time.
    // (listAllSessions would drop it anyway on the next real list mutation.)
    invalidateSessionPathCache(sessionId);
  }

  // Cache miss: scan all sessions to populate cache, then retry
  await listAllSessions();
  const resolved = getPathCache().get(sessionId);
  if (!resolved) return null;
  if (!existsSync(resolved)) {
    invalidateSessionPathCache(sessionId);
    return null;
  }
  return resolved;
}

export async function resolveSessionIdByPath(filePath: string): Promise<string | undefined> {
  const pathKey = sessionPathKey(filePath);
  const cached = getPathToIdCache().get(pathKey);
  if (cached) return cached;

  await listAllSessions();
  return getPathToIdCache().get(pathKey);
}

/**
 * Resolve a `header.parentSession` value (either a session file path or a bare
 * session id — see matchParentSessionId) to the parent's session id.
 */
export async function resolveParentSessionId(parentSession: string): Promise<string | undefined> {
  if (!parentSession) return undefined;
  // Both cache lookups answer without a list: a parent the scan has already seen (by path, or by id while its
  // file is still there) must not wait for the full list the path lookup falls back to.
  const byPath = getPathToIdCache().get(sessionPathKey(parentSession));
  if (byPath) return byPath;
  const knownPath = getPathCache().get(parentSession);
  if (knownPath && existsSync(knownPath)) return parentSession;
  const listed = await resolveSessionIdByPath(parentSession);
  if (listed) return listed;
  // Id form: only accept it when a session file with that id still exists.
  return (await resolveSessionPath(parentSession)) ? parentSession : undefined;
}

export function cacheSessionPath(sessionId: string, filePath: string): void {
  const normalizedPath = normalizePath(filePath);
  const pathKey = sessionPathKey(normalizedPath);
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const previousPath = pathCache.get(sessionId);
  const previousPathKey = previousPath ? sessionPathKey(previousPath) : undefined;
  const previousSessionId = reverseCache.get(pathKey);
  const previousOwnerPath = previousSessionId ? pathCache.get(previousSessionId) : undefined;
  if (previousPathKey && previousPathKey !== pathKey && reverseCache.get(previousPathKey) === sessionId) {
    reverseCache.delete(previousPathKey);
  }
  if (
    previousSessionId &&
    previousSessionId !== sessionId &&
    previousOwnerPath &&
    sessionPathKey(previousOwnerPath) === pathKey
  ) {
    pathCache.delete(previousSessionId);
  }
  pathCache.set(sessionId, normalizedPath);
  reverseCache.set(pathKey, sessionId);
}

export function invalidateSessionPathCache(sessionId: string): void {
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const filePath = pathCache.get(sessionId);
  pathCache.delete(sessionId);
  const pathKey = filePath ? sessionPathKey(filePath) : undefined;
  if (pathKey && reverseCache.get(pathKey) === sessionId) {
    reverseCache.delete(pathKey);
  }
}

/** Bounded, title-slot-aware header read (never loads message bodies). */
export function readSessionHeader(filePath: string): SessionHeader | null {
  return readSessionHeaderSync(filePath);
}

/** Full-file entry parse memoized on (path, size, mtimeMs). Read-only scans
 * (subagent history, file-reference checks, thinking routes) re-parse MB-scale
 * session files on every 15s reconcile poll and again at run end; the memo
 * turns each UNCHANGED file's parse into a single stat — the same convention
 * as scanSessionInfoCached. Stored on globalThis for hot-reload safety and
 * LRU-bounded. Entries are SHARED across cache hits: callers must treat them
 * as immutable (all current callers only read). */
interface SessionEntriesCacheEntry {
  size: number;
  mtimeMs: number;
  /** What the parse is charged against the cache budget: see sessionEntriesCharge. */
  charge: number;
  entries: SessionEntry[];
}

declare global {
  var __ompSessionEntriesCache: Map<string, SessionEntriesCacheEntry> | undefined;
}

const MAX_SESSION_ENTRIES_CACHE_ENTRIES = 32;
/** Total charged heap the cached parses may hold, and the most one file may be charged to be cached at all: a larger
 * one is parsed per request rather than pinning the whole budget and starving every other session's parse. */
const MAX_SESSION_ENTRIES_CACHE_BYTES = 256 * 1024 * 1024;
/** Object overhead of one parsed entry on top of its file bytes (measured: a file of 120 000 tiny entries parsed to
 * 1.44x its size, one of 18 000 large entries to 1.02x). */
const SESSION_ENTRY_HEAP_BYTES = 128;

/** The heap a file's parsed entries hold, as far as can be told without measuring: its bytes (large entries parse to
 * about their own size) plus the per-entry objects small ones mostly consist of. */
function sessionEntriesCharge(size: number, entries: SessionEntry[]): number {
  return size + entries.length * SESSION_ENTRY_HEAP_BYTES;
}

function getSessionEntriesCache(): Map<string, SessionEntriesCacheEntry> {
  if (!globalThis.__ompSessionEntriesCache) globalThis.__ompSessionEntriesCache = new Map();
  return globalThis.__ompSessionEntriesCache;
}

function loadSessionEntriesCached(filePath: string): SessionEntry[] {
  let size: number;
  let mtimeMs: number;
  try {
    const stat = statSync(filePath);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
  } catch {
    // Missing/unreadable file — mirror loadSessionFile's lenient empty result.
    return loadSessionFile(filePath).entries;
  }
  const cache = getSessionEntriesCache();
  const key = sessionPathKey(filePath);
  const cached = cache.get(key);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) {
    cache.delete(key);
    cache.set(key, cached);
    return cached.entries;
  }
  // Past the load ceiling the loader answers an empty parse: never cache that
  // under the giant's size, and drop the entry cached while it was smaller.
  if (size > MAX_SESSION_LOAD_BYTES) {
    cache.delete(key);
    return loadSessionFile(filePath).entries;
  }
  const entries = loadSessionFile(filePath).entries;
  const charge = sessionEntriesCharge(size, entries);
  if (charge > MAX_SESSION_ENTRIES_CACHE_BYTES) {
    // Alone over the budget (see the constant): drop what was cached while the file was smaller, keep nothing.
    cache.delete(key);
    return entries;
  }
  cache.set(key, { size, mtimeMs, charge, entries });
  // Two bounds: files and charged heap. The least recently read file goes first.
  let totalBytes = 0;
  for (const entry of cache.values()) totalBytes += entry.charge;
  while (cache.size > 1 && (cache.size > MAX_SESSION_ENTRIES_CACHE_ENTRIES || totalBytes > MAX_SESSION_ENTRIES_CACHE_BYTES)) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    totalBytes -= cache.get(oldestKey)?.charge ?? 0;
    cache.delete(oldestKey);
  }
  return entries;
}

/** Session entries without blob resolution (fine for reference/thinking scans). */
export function getSessionEntries(filePath: string): SessionEntry[] {
  return loadSessionEntriesCached(filePath);
}

/** Surface loadSessionFile's `too_large` marker (loadSessionEntriesCached
 * drops it by returning only `.entries`) without paying for a fresh parse:
 * the size check is a stat, and the cached read below serves everything
 * else. Header reads are bounded and succeed on giant files, so this check is
 * what tells a 413 (file too large) from a 404 (missing/malformed). */
function loadEntriesOrThrowTooLarge(filePath: string): SessionEntry[] {
  try {
    if (statSync(filePath).size > MAX_SESSION_LOAD_BYTES) {
      // The cached entry (keyed on the old, smaller size) can never match
      // again — drop it instead of letting it linger until LRU eviction.
      getSessionEntriesCache().delete(sessionPathKey(filePath));
      throw new SessionFileTooLargeError(filePath);
    }
  } catch (error) {
    if (error instanceof SessionFileTooLargeError) throw error;
    // Missing/unreadable — mirror loadSessionFile's lenient empty result;
    // loadSessionEntriesCached handles the same case identically.
  }
  return loadSessionEntriesCached(filePath);
}

/** Thrown by getSessionEntriesForDisplay when the session file exists but is
 * larger than MAX_SESSION_LOAD_BYTES. The header read is bounded and succeeds
 * on such files, so routes cannot rely on a null header to detect the
 * overload — without this error the loader's too_large marker was dropped
 * (`.entries` is the empty array) and routes returned 200 with an empty
 * transcript, making history look deleted. Routes catch this and respond 413
 * with the stable `session_file_too_large` code. */
export class SessionFileTooLargeError extends Error {
  readonly code = "session_file_too_large" as const;
  constructor(filePath: string) {
    super(`Session file is too large to open in omp-web: ${filePath}`);
    this.name = "SessionFileTooLargeError";
  }
}

/**
 * Display-path entry read for the session/context routes: reuses the memoized
 * (size, mtimeMs) parse cache WITHOUT blob resolution for entries that don't
 * reference blobs, and deep-copies ONLY the entries that do before resolving
 * their blob refs. The cache stays clean (shared objects are never mutated),
 * and the expensive deep copy is paid only for blob-bearing entries — the
 * common image-free session clones nothing (the array is shallow-copied).
 * Throws SessionFileTooLargeError when the file exceeds the load ceiling.
 */
export function getSessionEntriesForDisplay(filePath: string, options: ResolveBlobOptions = {}): SessionEntry[] {
  const entries = loadEntriesOrThrowTooLarge(filePath);
  return toDisplayEntries(entries, options);
}

/** Message/custom entries whose image blocks display reads turn into media URLs (so blobs stay unresolved). */
function isDeferredImageEntry(entry: SessionEntry): boolean {
  if (entry.type === "custom_message") {
    return Array.isArray(entry.content) && entry.content.some((block) => isRecord(block) && block.type === "image");
  }
  if (entry.type !== "message") return false;
  const message = entry.message as { role?: string; content?: unknown } | null | undefined;
  if (!message) return false;
  const content = message.content;
  return (
    (message.role === "toolResult" || message.role === "user" || message.role === "custom" || message.role === "developer") &&
    Array.isArray(content) &&
    content.some((block) => isRecord(block) && block.type === "image")
  );
}

/** Blob-resolution transform shared by the sync and deduplicated display
 * reads. */
function toDisplayEntries(entries: SessionEntry[], options: ResolveBlobOptions): SessionEntry[] {
  if (entries.length === 0) return entries;
  // Blob-bearing entries are deep-copied so resolution never mutates the
  // shared cache object; blob-free entries are shared as-is.
  const out: SessionEntry[] = new Array(entries.length);
  const copies: SessionEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (options.skipToolResultImages && isDeferredImageEntry(entry)) {
      // Caller turns these images into media URLs — share the entry without blob work.
      out[i] = entry;
      continue;
    }
    if (!containsBlobRef(entry)) {
      out[i] = entry;
      continue;
    }
    // Blob-bearing entries are deep-copied so resolution never mutates the
    // shared cache object.
    const copy = structuredClone(entry) as SessionEntry;
    out[i] = copy;
    copies.push(copy);
  }
  if (copies.length > 0) {
    resolveBlobRefsInEntries(copies, options);
  }
  return out;
}

// In-flight parse dedup, keyed like the entries cache. Concurrent display
// reads for the SAME file share one parse instead of stacking duplicate
// work: for cache-skipped oversized files this removes the double parse on
// same-tick requests, and it is the load-bearing correctness point once the
// parse moves into the (async) worker queue — without the map, concurrent
// callers would each enqueue their own parse. Stored on globalThis for
// hot-reload safety; bounded by the number of distinct files being read
// concurrently, and entries are removed as soon as their parse settles.
declare global {
  var __ompEntriesInFlight: Map<string, Promise<SessionEntry[]>> | undefined;
}

function getInFlightEntries(): Map<string, Promise<SessionEntry[]>> {
  if (!globalThis.__ompEntriesInFlight) globalThis.__ompEntriesInFlight = new Map();
  return globalThis.__ompEntriesInFlight;
}

/** Deduplicated display-path entry read. Semantically identical to
 * getSessionEntriesForDisplay; concurrent calls for the same file share one
 * parse and resolve to the SAME entry array (callers must treat it as
 * immutable, like all cached entry reads). Rejections are never memoized: a
 * transient failure must not poison later reads. */
export async function getSessionEntriesForDisplayAsync(
  filePath: string,
  options: ResolveBlobOptions = {},
): Promise<SessionEntry[]> {
  const key = sessionPathKey(filePath);
  const cache = getSessionEntriesCache();
  // Same too-large gate as the sync display read: past the load ceiling the
  // routes must get the structured 413 error, not an empty transcript — and
  // the stale (small-size) cache entry for this path can never match again.
  let stat: { size: number; mtimeMs: number } | null = null;
  try {
    stat = statSync(filePath);
  } catch {
    stat = null; // missing/unreadable: fall through to the lenient load
  }
  if (stat && stat.size > MAX_SESSION_LOAD_BYTES) {
    getSessionEntriesCache().delete(key);
    throw new SessionFileTooLargeError(filePath);
  }
  // Fast path: unchanged file is a single stat away (same key convention as
  // loadSessionEntriesCached) — no parse, no dedup bookkeeping.
  if (stat) {
    const cached = cache.get(key);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      cache.delete(key);
      cache.set(key, cached);
      return toDisplayEntries(cached.entries, options);
    }
  }

  const inFlight = getInFlightEntries().get(key);
  if (inFlight) return inFlight.then((entries) => toDisplayEntries(entries, options));

  // Defer the synchronous parse by one microtask so same-tick callers land
  // on the in-flight map instead of each starting their own parse.
  const parse = Promise.resolve().then(() => loadSessionEntriesCached(filePath));
  getInFlightEntries().set(key, parse);
  try {
    const entries = await parse;
    return toDisplayEntries(entries, options);
  } finally {
    const map = getInFlightEntries();
    if (map.get(key) === parse) map.delete(key);
  }
}

interface HistoryEntryRange {
  id: string;
  offset: number;
  length: number;
  firstKeptEntryId?: string;
  legacyCustom?: boolean;
  clientMessageId?: string;
  origin?: MessageOrigin;
}

/** One entry's line in its file: the bytes before its LF, a CR included. */
interface HistoryByteRange {
  offset: number;
  length: number;
}

/**
 * One transcript's entries without bodies (`historyEntryMetadata`), shared by every view of the file below. `entries`
 * covers the file through `fed`: a last line that parsed before its LF arrived is indexed too (`dangling`) and read
 * again once the LF lands. A file that only grew is indexed from `indexedBytes` on once the tail hash proves the bytes
 * before it untouched; anything else, and any doubt, indexes the file whole.
 */
interface HistoryFileEntries {
  pathKey: string;
  /** The file version these entries describe. */
  version: string;
  dev: number;
  ino: number;
  /** The header is missing or older than the current format: migration invents ids, so the file is always read whole. */
  whole: boolean;
  entries: SessionEntry[];
  /** Each entry's line, keyed by the entry object. */
  ranges: WeakMap<SessionEntry, HistoryByteRange>;
  /** The entries by id (the last of a repeated id, as a fresh walk makes it), so a rebuilt view need not walk them all. */
  byId: Map<string, SessionEntry>;
  /** Bytes through the last LF: everything before it is final. */
  indexedBytes: number;
  /** `indexedBytes`, plus a last line that parsed without its LF; its entry is the last of `entries`. */
  fed: number;
  /** sha1 of that line's bytes; null without one. */
  dangling: string | null;
  /** sha1 of the last `HISTORY_TAIL_BYTES` before `indexedBytes`. */
  tailHash: string;
  /** Memory charge of the entries. */
  bytes: number;
}

interface SessionHistoryIndex {
  pathKey: string;
  version: string;
  /** This view's own charge (rows, ids, metadata); `file` is charged once, through whichever view holds it. */
  bytes: number;
  file: HistoryFileEntries;
  /** The selected entries themselves, parallel to `rows`. */
  selected: SessionEntry[];
  rows: HistoryEntryRange[];
  entryIds: string[];
  positions: Map<string, number>;
  compactionId: string | null;
  metadata: Omit<SessionContext, "messages" | "entryIds">;
  leafId: string | null;
  tipId: string | null;
}

declare global {
  var __ompSessionHistoryIndexes: Map<string, SessionHistoryIndex> | undefined;
}

// Independent of the raw parse cache: ids, links, roles, labels and todo phases live here, never message bodies or
// compaction summaries. Each entry, row and map slot is charged by measured size; both LRU bounds apply.
const MAX_HISTORY_INDEX_BYTES = 64 * 1024 * 1024;
const MAX_HISTORY_INDEXES = 32;
/** Bytes before `indexedBytes` whose hash tells an append from an in-place rewrite. */
const HISTORY_TAIL_BYTES = 32 * 1024;
const HISTORY_SUFFIX_CHUNK_BYTES = 1024 * 1024;
/** Heap of one entry's own objects (the entry, its range, its WeakMap, by-id and array slots); its strings are charged by length. */
const HISTORY_ENTRY_BYTES = 200;
/** Heap of one row of a view (its object, id reference and map slot). */
const HISTORY_ROW_BYTES = 192;

function historyFileVersion(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function hashHistoryBytes(bytes: Uint8Array): string {
  return createHash("sha1").update(bytes).digest("hex");
}

/** The `length` bytes at `position`; fewer only where the file ends first. */
function readHistoryBytes(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const count = readSync(fd, buffer, read, length - read, position + read);
    if (count === 0) break;
    read += count;
  }
  return read === length ? buffer : buffer.subarray(0, read);
}

/** The shared loader still owns title slots, lenient parsing and migrations.
 * Discard bodies before retaining each entry; keep only selection inputs
 * (the tree's labels, the tool-result lookup and what selectSessionContext
 * reads). Never a message body: a view seeks those by `range` on demand. */
function historyEntryMetadata(entry: SessionEntry): SessionEntry {
  const compact: Record<string, unknown> = {
    type: entry.type, id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp,
  };
  if (typeof entry.activeLeafId === "string" || entry.activeLeafId === null) {
    compact.activeLeafId = entry.activeLeafId;
  }
  if (isClientMessageId(entry.clientMessageId)) compact.clientMessageId = entry.clientMessageId;
  if (entry.type === "message" && isRecord(entry.message)) {
    const message = entry.message;
    compact.message = {
      role: message.role, provider: message.provider, model: message.model,
      ...(message.role === "toolResult" && typeof message.toolCallId === "string" ? { toolCallId: message.toolCallId } : {}),
      ...(message.role === "toolResult" && message.toolName === "todo" ? {
        toolName: message.toolName, isError: message.isError,
        details: isRecord(message.details) ? { phases: message.details.phases } : undefined,
      } : {}),
    };
  } else if (entry.type === "custom_message") {
    compact.customType = entry.customType;
    compact.display = entry.display;
    if (entry.attribution === "user" || entry.attribution === "agent") compact.attribution = entry.attribution;
  } else if (entry.type === "label") {
    compact.targetId = entry.targetId;
    compact.label = entry.label;
  } else if (entry.type === "mode_change") {
    compact.mode = entry.mode;
    compact.data = isRecord(entry.data) ? { goal: entry.data.goal } : undefined;
  } else if (entry.type === "model_change") {
    Object.assign(compact, { model: entry.model, role: entry.role, provider: entry.provider, modelId: entry.modelId });
    if (entry.resolvedModelIsFallback === true) compact.resolvedModelIsFallback = true;
  } else if (entry.type === "thinking_level_change") {
    compact.thinkingLevel = entry.thinkingLevel;
    compact.configured = entry.configured;
  } else if (entry.type === "compaction") {
    compact.firstKeptEntryId = entry.firstKeptEntryId;
    compact.firstKeptEntryIndex = (entry as unknown as Record<string, unknown>).firstKeptEntryIndex;
  } else if (entry.type === "branch_summary") {
    compact.summary = entry.summary ? "present" : "";
  } else if (entry.type === "custom" && entry.customType === "user_todo_edit") {
    compact.customType = entry.customType;
    compact.data = isRecord(entry.data) ? { phases: entry.data.phases } : undefined;
  } else if (entry.type === "custom" && entry.customType === "client-message-entry") {
    compact.customType = entry.customType;
    const data = isRecord(entry.data) ? entry.data : {};
    const origin = parseMessageOrigin(data.origin);
    compact.data = {
      clientMessageId: data.clientMessageId,
      entryId: data.entryId,
      ...(origin ? { origin } : {}),
    };
  } else if (entry.type === "custom" && entry.customType === "client-message-resolution") {
    compact.customType = entry.customType;
    compact.data = { clientMessageIds: isRecord(entry.data) && Array.isArray(entry.data.clientMessageIds)
      ? entry.data.clientMessageIds.filter(isClientMessageId) : [] };
  }
  return compact as unknown as SessionEntry;
}

/** Copy an entry's strings off the parser's source: V8 carves JSON string values out of their line as slices, so an
 * id or timestamp left as parsed would pin its whole multi-megabyte line. Returns the copies and their length. */
function detachHistoryEntries(entries: SessionEntry[]): { entries: SessionEntry[]; chars: number } {
  const serialized = JSON.stringify(entries);
  return { entries: JSON.parse(serialized) as SessionEntry[], chars: serialized.length };
}

function historyEntriesCharge(count: number, chars: number): number {
  return count * HISTORY_ENTRY_BYTES + chars * 2;
}

/** Index the whole file: cold, or after any change that is not a proven append. The loader still owns title slots,
 * lenient parsing and migrations; the index keeps each entry's selection inputs and where its line is. */
function buildHistoryFile(filePath: string, version: string, stat: Stats | undefined): HistoryFileEntries {
  const ranges: HistoryByteRange[] = [];
  const loaded = loadSessionFile(filePath, {
    projectEntry(entry, offset, length) {
      // A line the loader keeps as it is (valid JSON that is no record) gets no compact form and no range.
      if (!isRecord(entry)) return entry;
      ranges.push({ offset, length });
      return historyEntryMetadata(entry);
    },
  });
  if (loaded.error === "too_large") throw new SessionFileTooLargeError(filePath);
  const size = stat?.size ?? 0;
  let indexedBytes = 0;
  let fed = 0;
  let dangling: string | null = null;
  let tailHash = hashHistoryBytes(new Uint8Array(0));
  if (stat) {
    const fd = openSync(filePath, "r");
    try {
      const last = ranges.at(-1);
      if (last && last.offset + last.length === size) {
        // The last entry's line has no LF yet: it is the dangling one, read again once the LF lands.
        indexedBytes = last.offset;
        fed = size;
        dangling = hashHistoryBytes(readHistoryBytes(fd, indexedBytes, size - indexedBytes));
      } else {
        // Only blank or torn lines follow the last entry, so the last LF is found from its line's end (or from the
        // end of a file without entries) and nothing after it is indexed.
        let from = last ? last.offset + last.length : Math.max(0, size - 4096);
        let lf = -1;
        for (;;) {
          lf = readHistoryBytes(fd, from, size - from).lastIndexOf(10);
          if (lf >= 0 || from === 0) break;
          from = Math.floor(from / 2);
        }
        indexedBytes = lf >= 0 ? from + lf + 1 : 0;
        fed = indexedBytes;
      }
      tailHash = hashHistoryBytes(readHistoryBytes(fd, Math.max(0, indexedBytes - HISTORY_TAIL_BYTES), Math.min(indexedBytes, HISTORY_TAIL_BYTES)));
    } finally {
      closeSync(fd);
    }
  }
  if (stat && historyFileVersion(statSync(filePath)) !== version) throw new Error("Session changed while indexing history");
  const header = stat ? readSessionHeaderSync(filePath) : null;
  const { entries, chars } = detachHistoryEntries(loaded.entries);
  // The loader projects exactly the object records, in order: each copy takes its line's range.
  const byEntry = new WeakMap<SessionEntry, HistoryByteRange>();
  const byId = new Map<string, SessionEntry>();
  let projected = 0;
  for (const entry of entries) {
    if (isRecord(entry)) byEntry.set(entry, ranges[projected++]);
    byId.set(entry?.id, entry);
  }
  return {
    pathKey: sessionPathKey(filePath), version, dev: stat?.dev ?? 0, ino: stat?.ino ?? 0,
    whole: header === null || (header.version ?? 1) < CURRENT_SESSION_VERSION,
    entries, ranges: byEntry, byId, indexedBytes, fed, dangling, tailHash,
    bytes: 256 + historyEntriesCharge(entries.length, chars),
  };
}

/** Index what was appended to `previous` since its version. Null when that is not provably all that changed (another
 * inode, a shrink, a rewritten tail, a legacy or headerless file, a record the loader would keep as it is) or the file
 * moved under the read: the caller then indexes the whole file, whose own guard applies. */
function advanceHistoryFile(previous: HistoryFileEntries, filePath: string, version: string, stat: Stats): HistoryFileEntries | null {
  if (previous.whole || previous.dev !== stat.dev || previous.ino !== stat.ino || stat.size < previous.fed) return null;
  const fd = openSync(filePath, "r");
  try {
    if (historyFileVersion(fstatSync(fd)) !== version) return null;
    // The bytes before the offset must be the ones indexed: an in-place rewrite keeps the size and the inode.
    const tailStart = Math.max(0, previous.indexedBytes - HISTORY_TAIL_BYTES);
    const tail = readHistoryBytes(fd, tailStart, previous.indexedBytes - tailStart);
    if (tail.length !== previous.indexedBytes - tailStart || hashHistoryBytes(tail) !== previous.tailHash) return null;
    let indexedBytes = previous.indexedBytes;
    if (previous.dangling !== null) {
      // The line indexed without its LF must still be that line, and the next byte its LF.
      const line = readHistoryBytes(fd, indexedBytes, previous.fed - indexedBytes);
      if (line.length !== previous.fed - indexedBytes || hashHistoryBytes(line) !== previous.dangling) return null;
      if (stat.size === previous.fed) return { ...previous, version };
      if (readHistoryBytes(fd, previous.fed, 1)[0] !== 10) return null;
      indexedBytes = previous.fed + 1;
    } else if (stat.size === previous.indexedBytes) {
      // Touched, not written.
      return { ...previous, version };
    }
    const added: SessionEntry[] = [];
    const addedRanges: HistoryByteRange[] = [];
    let doubtful = false;
    const indexLine = (bytes: Buffer, offset: number, length: number) => {
      const line = bytes.toString("utf8").trim();
      if (!line) return;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        return; // torn or malformed: skipped, as the loader skips it
      }
      // The loader drops the header's records and projects every plain object; anything else is left to a whole-file read.
      if (!isRecord(record)) {
        doubtful = true;
        return;
      }
      if (record.type === "session") return;
      addedRanges.push({ offset, length });
      added.push(historyEntryMetadata(record as unknown as SessionEntry));
    };
    let position = indexedBytes;
    const carry: Buffer[] = [];
    let carryBytes = 0;
    while (position < stat.size) {
      const chunk = readHistoryBytes(fd, position, Math.min(HISTORY_SUFFIX_CHUNK_BYTES, stat.size - position));
      if (chunk.length === 0) break; // shorter than stat said: the guard below sends the caller to a whole-file read
      let start = 0;
      for (let newline = chunk.indexOf(10); newline >= 0; newline = chunk.indexOf(10, start)) {
        indexLine(carryBytes > 0 ? Buffer.concat([...carry, chunk.subarray(start, newline)]) : chunk.subarray(start, newline),
          position + start - carryBytes, newline - start + carryBytes);
        carry.length = 0;
        carryBytes = 0;
        start = newline + 1;
      }
      if (start < chunk.length) {
        carry.push(chunk.subarray(start));
        carryBytes += chunk.length - start;
      }
      position += chunk.length;
    }
    if (position < stat.size) return null;
    indexedBytes = position - carryBytes;
    let fed = indexedBytes;
    let dangling: string | null = null;
    if (carryBytes > 0) {
      const bytes = carry.length === 1 ? carry[0] : Buffer.concat(carry);
      const before = added.length;
      indexLine(bytes, indexedBytes, carryBytes);
      if (added.length > before) {
        fed = stat.size;
        dangling = hashHistoryBytes(bytes);
      }
    }
    if (doubtful || historyFileVersion(fstatSync(fd)) !== version) return null;
    const tailHash = hashHistoryBytes(readHistoryBytes(fd, Math.max(0, indexedBytes - HISTORY_TAIL_BYTES), Math.min(indexedBytes, HISTORY_TAIL_BYTES)));
    const detached = detachHistoryEntries(added);
    detached.entries.forEach((entry, offset) => {
      previous.ranges.set(entry, addedRanges[offset]);
      previous.byId.set(entry?.id, entry);
    });
    return {
      ...previous, version, entries: previous.entries.concat(detached.entries), indexedBytes, fed, dangling, tailHash,
      bytes: previous.bytes + historyEntriesCharge(detached.entries.length, detached.chars),
    };
  } finally {
    closeSync(fd);
  }
}

/** What a row read re-applies to its parsed line: the loader's migrations, and the journal's client-message correlation. */
function historyRow(
  entry: SessionEntry, range: HistoryByteRange, correlation?: { clientMessageId: string; origin?: MessageOrigin },
): HistoryEntryRange {
  return {
    id: entry.id, ...range,
    ...(entry.type === "compaction" ? { firstKeptEntryId: entry.firstKeptEntryId } : {}),
    ...(correlation ? { clientMessageId: correlation.clientMessageId, origin: correlation.origin } : {}),
    ...(entry.type === "message" && entry.message.role === "custom" ? { legacyCustom: true } : {}),
  };
}

/** One leaf's view of the file's entries: the selection with its rows and branch metadata, no bodies. */
function buildHistoryView(file: HistoryFileEntries, leafId: string | undefined, includePreCompaction: boolean): SessionHistoryIndex {
  const { selected, compactionId, entryClientIds, ...metadata } = selectSessionContext(file.entries, leafId, { includePreCompaction, byId: file.byId });
  const rows = selected.map((entry) => historyRow(entry, file.ranges.get(entry)!, entryClientIds.get(entry.id)));
  const entryIds = rows.map((row) => row.id);
  const tipId = getLeafEntryId(file.entries);
  return {
    pathKey: file.pathKey, version: file.version, file, bytes: 256 + rows.length * HISTORY_ROW_BYTES,
    selected, rows, entryIds, positions: new Map(entryIds.map((id, position) => [id, position])), compactionId, metadata,
    leafId: leafId && file.entries.some((entry) => entry.id === leafId) ? leafId : tipId,
    tipId,
  };
}

/** The charged bytes of every cached view, each file's entries counted once. */
function historyIndexBytes(cache: Map<string, SessionHistoryIndex>): number {
  let total = 0;
  const files = new Set<HistoryFileEntries>();
  for (const view of cache.values()) {
    total += view.bytes;
    if (!files.has(view.file)) {
      files.add(view.file);
      total += view.file.bytes;
    }
  }
  return total;
}

/** One leaf's view at the file's current version, through the bounded LRU every reader shares. A file that only grew
 * since its entries were indexed advances them by the new suffix; any other change indexes it whole again. */
function getSessionHistoryIndex(
  filePath: string, leafId?: string, includePreCompaction = false,
): { index: SessionHistoryIndex; cache: Map<string, SessionHistoryIndex>; key: string } {
  const cache = globalThis.__ompSessionHistoryIndexes ??= new Map();
  const pathKey = sessionPathKey(filePath);
  const key = JSON.stringify([pathKey, leafId ?? null, includePreCompaction]);
  let stat: Stats | undefined;
  try { stat = statSync(filePath); } catch { /* Missing/unreadable: retain the lenient empty result. */ }
  if (stat && stat.size > MAX_SESSION_LOAD_BYTES) {
    invalidateSessionEntriesCache(filePath);
    throw new SessionFileTooLargeError(filePath);
  }
  const version = stat ? historyFileVersion(stat) : "";
  const cached = cache.get(key);
  if (cached && cached.version === version) {
    cache.delete(key);
    cache.set(key, cached);
    return { index: cached, cache, key };
  }
  // Views of this file at another version are stale; its entries stay, since a pure append only extends them.
  let entries: HistoryFileEntries | undefined;
  for (const [cachedKey, view] of cache) {
    if (view.pathKey !== pathKey) continue;
    entries ??= view.file;
    if (view.version !== version) cache.delete(cachedKey);
  }
  if (entries && entries.version !== version && stat) entries = advanceHistoryFile(entries, filePath, version, stat) ?? undefined;
  const file = entries ?? buildHistoryFile(filePath, version, stat);
  const index = buildHistoryView(file, leafId, includePreCompaction);
  // An unusually metadata-heavy file still opens, but cannot evict every
  // peer or retain more than the entire index budget by itself.
  if (stat && index.bytes + file.bytes <= MAX_HISTORY_INDEX_BYTES) cache.set(key, index);
  while (cache.size > MAX_HISTORY_INDEXES || historyIndexBytes(cache) > MAX_HISTORY_INDEX_BYTES) {
    cache.delete(cache.keys().next().value!);
  }
  return { index, cache, key };
}

/** Current active context IDs only; no body seeks or blob hydration. The
 * returned IDs are cached and immutable, like getSessionEntries results. */
export function getSessionContextBoundary(filePath: string): { entryIds: string[] } {
  const { index } = getSessionHistoryIndex(filePath);
  return { entryIds: index.entryIds };
}

/** Seek only page bodies. A file changed during indexing/reading must not
 * advance the browser cursor using offsets from a different file version. */
export function getSessionHistoryPage(
  filePath: string,
  cursor: SessionHistoryCursor | null,
  limit: number,
  leafId?: string,
  options: { deferThinking?: boolean; deferToolResultImages?: boolean; deferToolBodies?: boolean; includePreCompaction?: boolean } = {},
): { history: SessionHistoryPage; leafId: string | null; tipId: string | null } {
  const { index, cache, key } = getSessionHistoryIndex(filePath, leafId, !!options.includePreCompaction);
  const { start, end, ...page } = selectHistoryRange(index.entryIds, cursor, limit, index.positions);
  let rawEntries: SessionEntry[] = [];
  try {
    rawEntries = readHistoryRanges(filePath, index.version, index.rows.slice(start, end));
  } catch (error) {
    cache.delete(key);
    throw error;
  }
  const entries = toDisplayEntries(rawEntries, { skipToolResultImages: options.deferToolResultImages });
  const history: SessionHistoryPage = {
    ...page,
    context: {
      ...index.metadata,
      entryIds: index.entryIds.slice(start, end),
      messages: entries.map((entry, offset) => entry.type === "compaction"
        ? compactionUiMessage(entry, entry.id === index.compactionId)
        : entryToUiMessage(entry, { ...options, origin: index.rows[start + offset]?.origin })!),
    },
  };
  return { history, leafId: index.leafId, tipId: index.tipId };
}

/**
 * Every own prompt of one leaf's path, oldest first, including entries hidden by a compaction: the
 * prompt timeline's server source. Reads only the user-message lines through the history index
 * (candidates without a journal origin; bodies then apply the shared own-prompt rule).
 */
export function getSessionPrompts(filePath: string, leafId?: string): SessionPromptRow[] {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const { index, cache, key } = getSessionHistoryIndex(filePath, leafId, true);
      const rows: HistoryEntryRange[] = [];
      for (let i = 0; i < index.selected.length; i += 1) {
        const entry = index.selected[i]!;
        const row = index.rows[i];
        if (!row || row.origin) continue;
        const userMessage = entry.type === "message" && isRecord(entry.message) && entry.message.role === "user";
        const skillPrompt = entry.type === "custom_message" && entry.customType === "skill-prompt"
          && entry.display !== false && entry.attribution !== "agent";
        if (!userMessage && !skillPrompt) continue;
        rows.push(row);
      }
      if (rows.length === 0) return [];
      let entries: SessionEntry[];
      try {
        entries = readHistoryRanges(filePath, index.version, rows);
      } catch (error) {
        cache.delete(key);
        throw error;
      }
      const prompts: SessionPromptRow[] = [];
      for (let i = 0; i < entries.length; i += 1) {
        const raw = entries[i];
        if (!raw) continue;
        let candidate: PromptCandidate;
        let timestamp: number | null;
        if (raw.type === "message" && isRecord(raw.message)) {
          candidate = raw.message;
          timestamp = normalizeMessageTimestamp(raw.message.timestamp)
            ?? parseEntryTimestamp(typeof raw.timestamp === "string" ? raw.timestamp : "") ?? null;
        } else if (raw.type === "custom_message") {
          candidate = {
            role: "custom",
            customType: raw.customType,
            content: raw.content,
            display: raw.display,
            details: raw.details,
            attribution: raw.attribution,
          };
          timestamp = parseEntryTimestamp(typeof raw.timestamp === "string" ? raw.timestamp : "") ?? null;
        } else {
          continue;
        }
        if (!isOwnPromptMessage(candidate)) continue;
        const entryId = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : rows[i]!.id;
        prompts.push(sessionPromptRow(entryId, candidate, timestamp));
      }
      return prompts;
    } catch (error) {
      if (isHistoryChange(error) && attempt < 2) continue;
      throw error;
    }
  }
}

/** Parse an indexed line as the page reader always has: the loader's migrations are re-applied from the row (v1
 * assigned ids, v2 renamed hookMessage), so no migrated body is retained between requests. */
function parseHistoryRow(text: string, row: HistoryEntryRange): SessionEntry {
  const entry = JSON.parse(text.trim()) as SessionEntry;
  // Only what the line itself lacks in the loader's result: an id-less or link-less entry stays without the key.
  if (row.id !== undefined) entry.id = row.id;
  if (entry.type === "compaction" && row.firstKeptEntryId !== undefined) entry.firstKeptEntryId = row.firstKeptEntryId;
  if (entry.type === "message" && row.legacyCustom) {
    const message = entry.message as unknown as Record<string, unknown>;
    if (message.role === "hookMessage") message.role = "custom";
  }
  if (row.clientMessageId) entry.clientMessageId = row.clientMessageId;
  return entry;
}

/** Whether a failed read found the file changed (or shrunk) under it, which is worth one more attempt. */
function isHistoryChange(error: unknown): boolean {
  return error instanceof Error && /^Session (changed|truncated)/.test(error.message);
}

/** Rows this close together are read as one range: a synchronous read costs far more than the skipped bytes. */
const HISTORY_ROW_COALESCE_GAP_BYTES = 64 * 1024;
/** The most one merged range reads at once, so a whole context never becomes one buffer. */
const HISTORY_RUN_MAX_BYTES = 16 * 1024 * 1024;

/** Read lines from their byte ranges, applying what their rows say; the entries come back in the rows' order. The
 * file must be at `version` before and after, or the offsets cannot be trusted. */
function readHistoryRanges(filePath: string, version: string, rows: readonly HistoryEntryRange[]): SessionEntry[] {
  const entries: SessionEntry[] = new Array(rows.length);
  if (rows.length === 0) return entries;
  const fd = openSync(filePath, "r");
  try {
    if (historyFileVersion(fstatSync(fd)) !== version) throw new Error("Session changed before reading history");
    const order = rows.map((_, position) => position).sort((a, b) => rows[a].offset - rows[b].offset);
    for (let run = 0; run < order.length;) {
      const start = rows[order[run]].offset;
      let stop = start + rows[order[run]].length;
      let next = run + 1;
      while (next < order.length && rows[order[next]].offset - stop <= HISTORY_ROW_COALESCE_GAP_BYTES) {
        const row = rows[order[next]];
        const rowStop = Math.max(stop, row.offset + row.length);
        if (rowStop - start > HISTORY_RUN_MAX_BYTES) break;
        stop = rowStop;
        next++;
      }
      const bytes = readHistoryBytes(fd, start, stop - start);
      if (bytes.length !== stop - start) throw new Error("Session truncated while reading history");
      for (let position = run; position < next; position++) {
        const row = rows[order[position]];
        entries[order[position]] = parseHistoryRow(bytes.toString("utf8", row.offset - start, row.offset - start + row.length), row);
      }
      run = next;
    }
    if (historyFileVersion(fstatSync(fd)) !== version || historyFileVersion(statSync(filePath)) !== version) {
      throw new Error("Session changed while reading history");
    }
    return entries;
  } finally {
    closeSync(fd);
  }
}

/** The display options every indexed read of a session takes. */
interface SessionDisplayOptions {
  deferThinking: boolean;
  deferToolResultImages: boolean;
  deferToolBodies?: boolean;
}

export interface IndexedSessionRead {
  leafId: string | null;
  /** The session tree over the index's entries; the nodes the response tree keeps or previews carry their display
   * entries, the rest their compact ones. */
  tree: SessionTreeNode[];
  /** Null for the navigation (`meta`) shape. */
  context: SessionContext | null;
  /** The navigation shape's `messageCount`, `firstMessage`, model and thinking levels; null otherwise. */
  summary: SessionContextSummary | null;
}

/** The nodes whose bodies the response tree reads (projectTreeForResponse): every node it keeps — a root, or one
 * whose children are not a single chain — and, under each, the entries down to the first message of every chain it
 * contracts. */
function treeEntryNodes(roots: SessionTreeNode[]): SessionTreeNode[] {
  const nodes = new Set<SessionTreeNode>();
  // Hand-edited files can link a node under itself; each node is entered once.
  const entered = new Set<SessionTreeNode>();
  // A kept node to enter (`preview` undefined), or a chain to follow from `node` once an entry above it yielded a
  // preview. Explicit, not recursive: a file may nest tens of thousands of branch points.
  const stack: { node: SessionTreeNode; preview?: boolean }[] = [];
  const pushChains = (node: SessionTreeNode) => {
    for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i], preview: false });
  };
  for (let i = roots.length - 1; i >= 0; i--) stack.push({ node: roots[i] });
  for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
    if (frame.preview === undefined) {
      if (entered.has(frame.node)) continue;
      entered.add(frame.node);
      nodes.add(frame.node);
      pushChains(frame.node);
      continue;
    }
    let current = frame.node;
    let preview = frame.preview;
    while (!entered.has(current)) {
      entered.add(current);
      // Once a chain entry yielded a preview, nothing below it is read until the chain's kept node.
      if (!preview) {
        nodes.add(current);
        if (isRecord(current.entry) && current.entry.type === "message" && isRecord(current.entry.message)) preview = true;
      }
      if (current.children.length === 1) {
        current = current.children[0];
        continue;
      }
      nodes.add(current);
      pushChains(current);
      break;
    }
  }
  return [...nodes];
}

/** `readSession` through the history index: the leaf, the tree and the active context come from the compact entries
 * and byte-range row reads, so a write costs the index its new suffix and never a second parse of the file. The
 * result is what buildSessionTree, getLeafEntryId, buildSessionContext and buildSessionContextSummary make of the
 * whole file's display entries. */
function readSessionFromIndex(filePath: string, options: SessionDisplayOptions & { meta: boolean }): IndexedSessionRead {
  const { index } = getSessionHistoryIndex(filePath);
  const display: SessionDisplayOptions = {
    deferThinking: options.deferThinking, deferToolResultImages: options.deferToolResultImages, deferToolBodies: options.deferToolBodies,
  };
  const blobs = { skipToolResultImages: options.deferToolResultImages };
  let context: SessionContext | null = null;
  if (!options.meta) {
    const entries = toDisplayEntries(readHistoryRanges(filePath, index.version, index.rows), blobs);
    context = {
      ...index.metadata,
      entryIds: index.entryIds,
      messages: entries.map((entry, offset) => entry.type === "compaction"
        ? compactionUiMessage(entry, entry.id === index.compactionId)
        : entryToUiMessage(entry, { ...display, origin: index.rows[offset]?.origin })!),
    };
  }
  const tree = buildSessionTree(index.file.entries);
  const shown = treeEntryNodes(tree).filter((node) => index.file.ranges.has(node.entry));
  const entries = toDisplayEntries(
    readHistoryRanges(filePath, index.version, shown.map((node) => historyRow(node.entry, index.file.ranges.get(node.entry)!))), blobs,
  );
  shown.forEach((node, position) => { node.entry = entries[position]; });
  let summary: SessionContextSummary | null = null;
  if (options.meta) {
    const first = index.selected.findIndex((entry: SessionEntry) => entry.type === "branch_summary"
      ? Boolean(entry.summary)
      : entry.type === "message" && isRecord(entry.message) && entry.message.role === "user");
    const firstMessage = first < 0 ? "(no messages)" : buildSessionContextSummary(
      toDisplayEntries(readHistoryRanges(filePath, index.version, [historyRow(index.selected[first], index.file.ranges.get(index.selected[first])!)]), blobs),
      index.selected[first].id, display,
    ).firstMessage;
    summary = {
      messageCount: index.rows.length, firstMessage, model: index.metadata.model,
      ...thinkingMetadata(index.metadata.observedThinkingLevel, index.metadata.configuredThinkingLevel),
    };
  }
  return { leafId: index.leafId, tree, context, summary };
}

/** The whole-file path, the fallback: the shared parse cache, blob resolution on copies, and every conversion over all entries. */
async function readSessionWhole(filePath: string, options: SessionDisplayOptions & { meta: boolean }): Promise<IndexedSessionRead> {
  const displayEntries = await getSessionEntriesForDisplayAsync(filePath, { skipToolResultImages: options.deferToolResultImages });
  const leafId = getLeafEntryId(displayEntries);
  return {
    leafId,
    tree: buildSessionTree(displayEntries),
    context: options.meta ? null : buildSessionContext(displayEntries, leafId, options),
    summary: options.meta ? buildSessionContextSummary(displayEntries, leafId, options) : null,
  };
}

/** `readSession` (tree, leaf, active context or navigation summary) from the history index. A file that keeps changing
 * under the reads ends on the whole-file path, whose parse is lenient and never refuses. */
export async function readSessionIndexed(
  filePath: string, options: SessionDisplayOptions & { meta: boolean },
): Promise<IndexedSessionRead> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return readSessionFromIndex(filePath, options);
    } catch (error) {
      if (!isHistoryChange(error)) throw error;
    }
  }
  return readSessionWhole(filePath, options);
}

/** One entry's body by id (the first with it), read from its byte range through the history index: never a whole-file
 * parse, with the migrations the page rows re-apply. Blob refs stay unresolved, as in getSessionEntries; null when no
 * entry has the id. */
export function getSessionEntryBody(filePath: string, entryId: string): SessionEntry | null {
  return findSessionEntryBody(filePath, (entry) => entry.id === entryId);
}

/** The last toolResult message with this `toolCallId` (the UI's last-wins map); otherwise as getSessionEntryBody. */
export function getSessionToolResultBody(filePath: string, toolCallId: string): SessionEntry | null {
  return findSessionEntryBody(filePath, (entry) => entry.type === "message" && isRecord(entry.message)
    && entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId, true);
}

function findSessionEntryBody(filePath: string, matches: (entry: SessionEntry) => boolean, last = false): SessionEntry | null {
  const findIn = (entries: readonly SessionEntry[]): SessionEntry | null => {
    if (!last) return entries.find(matches) ?? null;
    for (let i = entries.length - 1; i >= 0; i--) if (matches(entries[i])) return entries[i];
    return null;
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { index } = getSessionHistoryIndex(filePath);
      const entry = findIn(index.file.entries);
      const range = entry && typeof entry === "object" ? index.file.ranges.get(entry) : undefined;
      if (!entry || !range) return null;
      return readHistoryRanges(filePath, index.version, [historyRow(entry, range)])[0];
    } catch (error) {
      // A file past the load ceiling has no index; the lenient parse below answers an empty list, as it always did.
      if (!isHistoryChange(error) && !(error instanceof SessionFileTooLargeError)) throw error;
    }
  }
  // Still moving, or too large to index: the whole-file parse is lenient.
  return findIn(getSessionEntries(filePath));
}

function parseTodoPhases(value: unknown): TodoPhase[] | null {
  if (!Array.isArray(value)) return null;
  const statuses = new Set(["pending", "in_progress", "completed", "blocked", "abandoned"]);
  const phases: TodoPhase[] = [];
  for (const phase of value) {
    if (!isRecord(phase) || typeof phase.name !== "string" || !Array.isArray(phase.tasks)) return null;
    const tasks = [];
    for (const task of phase.tasks) {
      if (!isRecord(task) || typeof task.content !== "string" || typeof task.status !== "string" || !statuses.has(task.status)) return null;
      if (task.blocker !== undefined && typeof task.blocker !== "string") return null;
      tasks.push({
        content: task.content,
        status: task.status as TodoPhase["tasks"][number]["status"],
        ...(typeof task.blocker === "string" ? { blocker: task.blocker } : {}),
      });
    }
    phases.push({ name: phase.name, tasks });
  }
  return phases;
}

/** Latest valid todo snapshot on the selected branch, without exposing tool metadata to the client. */
export function getTodoPhasesFromEntries(entries: SessionEntry[], leafId?: string | null, byId?: Map<string, SessionEntry>): TodoPhase[] {
  if (leafId === null || entries.length === 0) return [];
  byId ??= new Map(entries.map((entry) => [entry.id, entry]));
  const resolvedLeafId = leafId ? leafId : getLeafEntryId(entries, byId);
  let entry = resolvedLeafId ? byId.get(resolvedLeafId) : undefined;
  const path: SessionEntry[] = [];
  const seen = new Set<string>();
  while (entry && !seen.has(entry.id)) {
    seen.add(entry.id);
    path.push(entry);
    entry = entry.parentId ? byId.get(entry.parentId) : undefined;
  }

  for (let index = 0; index < path.length; index++) {
    const current = path[index];
    if (current.type === "custom" && current.customType === "user_todo_edit") {
      const phases = isRecord(current.data) ? parseTodoPhases(current.data.phases) : null;
      if (phases) return phases;
    }
    if (current.type === "message" && isRecord(current.message) && current.message.role === "toolResult") {
      const message = current.message as { role?: string; toolName?: string; isError?: boolean; details?: unknown };
      if (message.toolName !== "todo" || message.isError) continue;
      const phases = isRecord(message.details) ? parseTodoPhases(message.details.phases) : null;
      if (phases) return phases;
    }
  }
  return [];
}

/** The goal still open at the end of a root→leaf path. Like omp's resume, the last mode change of any kind decides. */
function goalFromPath(path: readonly SessionEntry[]): SessionGoal | undefined {
  for (let index = path.length - 1; index >= 0; index--) {
    const entry = path[index];
    if (entry.type !== "mode_change") continue;
    if (entry.mode !== "goal" && entry.mode !== "goal_paused") return undefined;
    return readSessionGoal(entry.data?.goal, entry.mode === "goal") ?? undefined;
  }
  return undefined;
}

const SUPERSEDED_COMPACTION_SUMMARY = "[Superseded compaction summary elided after a newer compaction]";

/**
 * Build the display context for a leaf. Port of oh-my-pi's buildSessionContext
 * (session/session-context.ts) path-walk semantics — leaf→root walk with a
 * cycle guard, firstKeptEntryId compaction collapsing, role-based model
 * tracking with legacy assistant-message inference — combined with pi-web's
 * UI message conversion: messages/entryIds stay parallel so fork/navigation
 * targets remain aligned, and the active compaction summary is emitted first
 * (the collapsed view the pi-web UI is built around).
 */
export function buildSessionContext(
  entries: SessionEntry[],
  leafId?: string | null,
  options: { deferThinking?: boolean; deferToolResultImages?: boolean; deferToolBodies?: boolean; includePreCompaction?: boolean; shownOnly?: boolean } = {},
): SessionContext {
  const { selected, compactionId, entryClientIds, ...metadata } = selectSessionContext(entries, leafId, options);
  const visible = options.shownOnly ? filterShownImageEntries(selected) : selected;
  return {
    ...metadata,
    entryIds: visible.map((entry) => entry.id),
    messages: visible.map((entry) => {
      if (entry.type === "compaction") return compactionUiMessage(entry, entry.id === compactionId);
      const correlation = entryClientIds.get(entry.id);
      const message = entryToUiMessage(
        correlation ? { ...entry, clientMessageId: correlation.clientMessageId } as SessionEntry : entry,
        options,
      )!;
      return correlation?.origin && message.role === "user" ? { ...message, origin: correlation.origin } : message;
    }),
  };
}

/** First `{type:"text"}` block's text in a message content array ("" when none). */
function textBlockText(content: readonly unknown[]): string {
  for (const block of content) {
    if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string") {
      return block.text;
    }
  }
  return "";
}

/** What the navigation (`?meta=1`) shape of a session read says about its active context. */
export interface SessionContextSummary {
  messageCount: number;
  firstMessage: string;
  model: SessionContext["model"];
  thinkingLevel: string;
  observedThinkingLevel?: string;
  configuredThinkingLevel?: string;
}

/**
 * The two `info` fields derived from the active context — `messageCount` and
 * `firstMessage` — without converting a whole transcript into UI messages,
 * plus the branch's `model`/`thinkingLevel` (the meta shape carries them in
 * `info` because it has no `context`). `GET /api/sessions/[id]?meta=1` needs
 * them for a navigation-only response, where building (and then dropping) a
 * multi-megabyte context would defeat the point of the meta shape.
 */
export function buildSessionContextSummary(
  entries: SessionEntry[],
  leafId?: string | null,
  options: { deferThinking?: boolean; deferToolResultImages?: boolean; deferToolBodies?: boolean; includePreCompaction?: boolean } = {},
): SessionContextSummary {
  const { selected, model, observedThinkingLevel, configuredThinkingLevel } = selectSessionContext(entries, leafId, options);
  let firstMessage = "(no messages)";
  for (const entry of selected) {
    const userMessage = entry.type === "branch_summary"
      ? Boolean(entry.summary)
      : entry.type === "message" && isRecord(entry.message) && entry.message.role === "user";
    if (!userMessage) continue;
    const message = entryToUiMessage(entry, options);
    const content = message && "content" in message ? message.content : undefined;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content) ? textBlockText(content) : "";
    firstMessage = text || "(no messages)";
    break;
  }
  return { messageCount: selected.length, firstMessage, model, ...thinkingMetadata(observedThinkingLevel, configuredThinkingLevel) };
}

function thinkingMetadata(observedThinkingLevel?: string, configuredThinkingLevel?: string) {
  return {
    thinkingLevel: observedThinkingLevel ?? "off",
    ...(observedThinkingLevel !== undefined ? { observedThinkingLevel } : {}),
    ...(configuredThinkingLevel !== undefined ? { configuredThinkingLevel } : {}),
  };
}

/** Select ordering and branch metadata without converting message bodies. */
function selectSessionContext(
  entries: SessionEntry[],
  leafId?: string | null,
  options: { includePreCompaction?: boolean; byId?: Map<string, SessionEntry> } = {},
) {
  const empty = { selected: [] as SessionEntry[], compactionId: null as string | null, ...thinkingMetadata(), model: null as SessionContext["model"], todoPhases: [] as TodoPhase[], entryClientIds: new Map<string, { clientMessageId: string; origin?: MessageOrigin }>() };
  const byId = options.byId ?? new Map<string, SessionEntry>();
  if (!options.byId) for (const e of entries) byId.set(e.id, e);
  if (leafId === null) return empty;
  const resolvedLeafId = (leafId !== undefined && byId.has(leafId) ? leafId : undefined) ?? getLeafEntryId(entries, byId);
  const leaf = resolvedLeafId ? byId.get(resolvedLeafId) : undefined;
  if (!leaf) return empty;

  // Walk leaf → root, stopping at the first corrupt parent cycle.
  const path: SessionEntry[] = [];
  const seen = new Set<string>();
  let current: SessionEntry | undefined = leaf;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    path.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  path.reverse();

  let observedThinkingLevel: string | undefined;
  let configuredThinkingLevel: string | undefined;
  let hasThinkingEntry = false;
  let preFallbackThinking: { observed?: string; configured?: string } | undefined;
  let previousWasFallbackHop = false;
  let thinkingFromFallbackHop = false;
  const models: Record<string, string> = {};
  // Explicit defaults take precedence over temporary assistant fallbacks.
  let hasExplicitDefaultModel = false;
  let compaction: CompactionEntry | null = null;
  const persistedClientMessageIds = new Set<string>();
  const resolvedClientMessageIds = new Set<string>();
  // The journal names its message by id, so only entries on the active path count: an abandoned branch's are never visited.
  const journaled = new Map<string, { clientMessageId: string; origin?: MessageOrigin }>();
  for (const entry of path) {
    if (entry.type === "custom" && entry.customType === "client-message-entry" && isRecord(entry.data)
      && isClientMessageId(entry.data.clientMessageId) && typeof entry.data.entryId === "string") {
      const origin = parseMessageOrigin(entry.data.origin);
      journaled.set(entry.data.entryId, {
        clientMessageId: entry.data.clientMessageId,
        ...(origin ? { origin } : {}),
      });
    }
  }
  const entryClientIds = new Map<string, { clientMessageId: string; origin?: MessageOrigin }>();
  for (const entry of path) {
    if (entry.type === "message" || entry.type === "custom_message") {
      const journal = journaled.get(entry.id);
      const clientMessageId = isClientMessageId(entry.clientMessageId) ? entry.clientMessageId : journal?.clientMessageId;
      if (clientMessageId) {
        entryClientIds.set(entry.id, {
          clientMessageId,
          ...(journal?.origin ? { origin: journal.origin } : {}),
        });
        persistedClientMessageIds.add(clientMessageId);
      }
    } else if (entry.type === "custom" && entry.customType === "client-message-resolution"
      && isRecord(entry.data) && Array.isArray(entry.data.clientMessageIds)) {
      for (const id of entry.data.clientMessageIds) if (isClientMessageId(id)) resolvedClientMessageIds.add(id);
    }
    if (entry.type === "thinking_level_change") {
      observedThinkingLevel = typeof entry.thinkingLevel === "string" ? entry.thinkingLevel : undefined;
      if (typeof entry.configured === "string") configuredThinkingLevel = entry.configured;
      else if (entry.configured === null) configuredThinkingLevel = undefined;
      hasThinkingEntry = true;
      thinkingFromFallbackHop = previousWasFallbackHop;
      // A user pick outside a fallback hop replaces the baseline, so the next hop snapshots this pick.
      if (!previousWasFallbackHop) preFallbackThinking = undefined;
    } else if (entry.type === "model_change") {
      // On resume omp discards the effort applied by a retry hop, not a later user pick.
      // Across chained hops keep the first snapshot until a non-hop model change.
      if (entry.resolvedModelIsFallback !== true) preFallbackThinking = undefined;
      else if (!preFallbackThinking && hasThinkingEntry) {
        preFallbackThinking = { observed: observedThinkingLevel, configured: configuredThinkingLevel };
      }
      if (entry.model) {
        const role = entry.role ?? "default";
        models[role] = entry.model;
        if (role === "default") hasExplicitDefaultModel = true;
      } else if (entry.provider && entry.modelId) {
        models.default = `${entry.provider}/${entry.modelId}`;
        hasExplicitDefaultModel = true;
      }
    } else if (entry.type === "message" && isRecord(entry.message) && entry.message.role === "assistant") {
      if (!hasExplicitDefaultModel && entry.message.provider && entry.message.model) {
        models.default = `${entry.message.provider}/${entry.message.model}`;
      }
    } else if (entry.type === "compaction") {
      compaction = entry;
    }
    previousWasFallbackHop = entry.type === "model_change" && entry.resolvedModelIsFallback === true;
  }
  if (preFallbackThinking && thinkingFromFallbackHop) {
    observedThinkingLevel = preFallbackThinking.observed;
    configuredThinkingLevel = preFallbackThinking.configured;
  }

  const selected: SessionEntry[] = [];
  const appendEntry = (entry: SessionEntry) => {
    if (entry.type === "compaction" || entry.type === "custom_message"
      || (entry.type === "message" && isRecord(entry.message))
      || (entry.type === "branch_summary" && entry.summary)) {
      selected.push(entry);
    }
  };
  if (compaction && !options.includePreCompaction) {
    const activeCompaction = compaction;
    appendEntry(activeCompaction);
    const compactionIdx = path.findIndex((e) => e.type === "compaction" && e.id === activeCompaction.id);
    let foundFirstKept = false;
    for (let i = 0; i < compactionIdx; i++) {
      const entry = path[i];
      if (entry.id === activeCompaction.firstKeptEntryId) foundFirstKept = true;
      if (foundFirstKept) appendEntry(entry);
    }
    for (let i = compactionIdx + 1; i < path.length; i++) appendEntry(path[i]);
  } else {
    for (const entry of path) appendEntry(entry);
  }

  let model: SessionContext["model"] = null;
  const defaultModel = models.default;
  if (defaultModel) {
    const separator = defaultModel.indexOf("/");
    model = separator > 0
      ? { provider: defaultModel.slice(0, separator), modelId: defaultModel.slice(separator + 1) }
      : { provider: "", modelId: defaultModel };
  }
  const goal = goalFromPath(path);
  return {
    selected, compactionId: compaction?.id ?? null, ...thinkingMetadata(observedThinkingLevel, configuredThinkingLevel),
    model, todoPhases: getTodoPhasesFromEntries(entries, leafId, byId),
    ...(goal ? { goal } : {}),
    ...(persistedClientMessageIds.size ? { persistedClientMessageIds: [...persistedClientMessageIds] } : {}),
    entryClientIds,
    ...(resolvedClientMessageIds.size ? { resolvedClientMessageIds: [...resolvedClientMessageIds] } : {}),
  };
}

function parseEntryTimestamp(timestamp: string): number | undefined {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/** Message-level timestamps arrive as epoch numbers on the wire but ISO
 *  strings in hand-edited/imported files — normalize both to number|undefined
 *  so downstream arithmetic never sees a string (NaN / Invalid Date). */
function normalizeMessageTimestamp(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") return parseEntryTimestamp(value);
  return undefined;
}

/** Pass-through branches (user/assistant/toolResult) return the raw message
 *  object — repair only its timestamp, copying when it needs it. */
function withNormalizedTimestamp(message: AgentMessage): AgentMessage {
  const raw = message.timestamp;
  const timestamp = normalizeMessageTimestamp(raw);
  return timestamp === raw ? message : { ...message, timestamp };
}

/**
 * toolResult `details` is provider/tool-internal metadata that dominates real
 * history payloads (measured 643KB of a 1.34MB context on a 533-entry session),
 * and the history UI reads exactly two keys from it: details.patch and
 * details.diff (components/MessageView.tsx getResultDiff). Serialization
 * allowlists those keys — extend the allowlist if MessageView ever reads more.
 * Task toolResults additionally keep a SIZE-BOUNDED subset of their
 * results/progress (telemetry, no full output) so the message flow can render
 * a per-subagent summary. On-disk parsing (loadSessionFile/getSessionEntries)
 * keeps full details.
 */
const TASK_DETAIL_MAX_TEXT = 240;
const TASK_DETAIL_MAX_ROWS = 50;

function truncateTaskDetailText(value: string): string {
  if (value.length <= TASK_DETAIL_MAX_TEXT) return value;
  // Cut by code point so a boundary can never split a surrogate pair.
  return `${[...value].slice(0, TASK_DETAIL_MAX_TEXT).join("")}…`;
}

function taskDetailAsync(value: unknown): Record<string, string> | undefined {
  // Project async to its documented fields only (state/jobId/type) — extra
  // payload fields must not ride the bounded history response.
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const key of ["state", "jobId", "type"] as const) {
    if (typeof value[key] === "string") out[key] = truncateTaskDetailText(value[key]);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const TASK_DETAIL_PROGRESS_KEYS = [
  "index", "id", "agent", "agentSource", "status", "task", "assignment", "lastIntent",
  "toolCount", "requests", "tokens", "contextTokens", "contextWindow", "cost", "durationMs",
  "modelRole", "resolvedModel", "resolvedModelIsFallback", "retryFailure",
] as const;

const TASK_DETAIL_RESULT_KEYS = [
  "index", "id", "agent", "agentSource", "status", "task", "assignment", "exitCode",
  "truncated", "structuredOutput", "durationMs", "tokens", "requests", "contextTokens",
  "contextWindow", "modelRole", "resolvedModel", "resolvedModelIsFallback", "error",
  "aborted", "abortReason", "outputPath", "patchPath", "branchName", "retryFailure",
] as const;

function keepTaskToolResultDetails(details: Record<string, unknown>): Record<string, unknown> | null {
  const kept: Record<string, unknown> = {};
  const results = Array.isArray(details.results) ? details.results : [];
  const progress = Array.isArray(details.progress) ? details.progress : [];
  if (results.length === 0 && progress.length === 0 && !isRecord(details.async)) return null;

  if (typeof details.totalDurationMs === "number") kept.totalDurationMs = details.totalDurationMs;
  if (isRecord(details.async)) {
    const asyncInfo = taskDetailAsync(details.async);
    if (asyncInfo) kept.async = asyncInfo;
  }

  const pickRecord = (raw: unknown, keys: readonly string[]): Record<string, unknown> | null => {
    if (!isRecord(raw)) return null;
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      if (raw[key] !== undefined) out[key] = raw[key];
    }
    // Bound every string field that rides the history payload.
    for (const key of ["task", "assignment", "error", "abortReason", "lastIntent", "agent", "modelRole", "resolvedModel", "outputPath", "patchPath", "branchName"] as const) {
      if (typeof out[key] === "string") out[key] = truncateTaskDetailText(out[key]);
    }
    // Settled results carry cost in `usage.cost`, not top-level `cost`.
    if (typeof out.cost !== "number") {
      const usageCost = taskResultUsageCost(raw.usage);
      if (usageCost !== undefined) out.cost = usageCost;
    }
    // Project nested objects to bounded, UI-only shapes.
    if (raw.retryFailure !== undefined) {
      const retryFailure = taskResultRetryFailure(raw.retryFailure, truncateTaskDetailText);
      if (retryFailure) out.retryFailure = retryFailure;
      else delete out.retryFailure;
    }
    if (raw.structuredOutput !== undefined) {
      const structuredOutput = taskResultStructuredOutput(raw.structuredOutput, truncateTaskDetailText);
      if (structuredOutput) out.structuredOutput = structuredOutput;
      else delete out.structuredOutput;
    }
    return out;
  };

  if (progress.length > 0) {
    kept.progress = progress
      .slice(0, TASK_DETAIL_MAX_ROWS)
      .map((raw) => pickRecord(raw, TASK_DETAIL_PROGRESS_KEYS))
      .filter((entry): entry is Record<string, unknown> => entry !== null);
  }
  if (results.length > 0) {
    kept.results = results
      .slice(0, TASK_DETAIL_MAX_ROWS)
      .map((raw) => pickRecord(raw, TASK_DETAIL_RESULT_KEYS))
      .filter((entry): entry is Record<string, unknown> => entry !== null);
  }
  return Object.keys(kept).length > 0 ? kept : null;
}

function keepHubToolResultDetails(details: Record<string, unknown>): Record<string, unknown> | null {
  const op = details.op;
  if (typeof op !== "string" || (op !== "send" && op !== "jobs")) return null;
  const kept: Record<string, unknown> = { op };
  if (op === "send") {
    const to = hubDetailTargets(details.to);
    if (to) kept.to = to;
    if (Array.isArray(details.receipts)) {
      const receipts = details.receipts
        .slice(0, TASK_DETAIL_MAX_ROWS)
        .map((raw) => {
          if (!isRecord(raw)) return null;
          const out: Record<string, string> = {};
          if (typeof raw.to === "string") out.to = truncateTaskDetailText(raw.to);
          if (typeof raw.outcome === "string") out.outcome = truncateTaskDetailText(raw.outcome);
          return Object.keys(out).length > 0 ? out : null;
        })
        .filter((entry): entry is Record<string, string> => entry !== null);
      if (receipts.length > 0) kept.receipts = receipts;
    }
  } else {
    if (Array.isArray(details.jobs)) {
      const jobs = details.jobs
        .slice(0, TASK_DETAIL_MAX_ROWS)
        .map((raw) => {
          if (!isRecord(raw)) return null;
          const out: Record<string, unknown> = {};
          for (const key of ["id", "type", "status", "label", "resolvedModel"] as const) {
            if (typeof raw[key] === "string") out[key] = truncateTaskDetailText(raw[key]);
          }
          if (typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)) out.durationMs = raw.durationMs;
          return Object.keys(out).length > 0 ? out : null;
        })
        .filter((entry): entry is Record<string, unknown> => entry !== null);
      if (jobs.length > 0) kept.jobs = jobs;
    }
  }
  return Object.keys(kept).length > 1 ? kept : null;
}

function hubDetailTargets(value: unknown): string[] | undefined {
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : undefined;
  if (!list) return undefined;
  const out = list
    .filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    .slice(0, TASK_DETAIL_MAX_ROWS)
    .map((entry) => truncateTaskDetailText(entry));
  return out.length > 0 ? out : undefined;
}

function stripToolResultDetails(message: AgentMessage): AgentMessage {
  if (message.role !== "toolResult" || message.details === undefined) return message;
  const { details, ...rest } = message;
  if (isRecord(details)) {
    const kept: Record<string, unknown> = {};
    if (typeof details.patch === "string") kept.patch = details.patch;
    if (typeof details.diff === "string") kept.diff = details.diff;
    if (message.toolName === "task") {
      const taskDetails = keepTaskToolResultDetails(details);
      if (taskDetails) Object.assign(kept, taskDetails);
    }
    if (message.toolName === "hub") {
      const hubDetails = keepHubToolResultDetails(details);
      if (hubDetails) Object.assign(kept, hubDetails);
    }
    if (Object.keys(kept).length > 0) return { ...rest, details: kept };
  }
  return rest;
}

/**
 * Per-message fields the history UI never reads dominate the session
 * response (measured 2.1 MB of a 3.7 MB context on a 597-message session;
 * inputTransformations alone is 53% — #307). They are provider-internal
 * (opaque thinking signatures, request controls, context snapshots) and no
 * reader in components/, hooks/, lib/ or app/ touches them, so the display
 * context drops them. The on-disk session file keeps the full message.
 *
 * Real payloads also nest the signatures inside content blocks — a thinking
 * block carries thinkingSignature and a text block textSignature (see
 * tests/fixtures/omp-delta-stream.ndjson) — so the strip walks the blocks
 * too. transcriptToMarkdown reads only block.thinking / block.text, never
 * the signatures, so dropping them changes no rendered output.
 */
const UNUSED_ASSISTANT_MESSAGE_FIELDS = [
  "inputTransformations",
  "thinkingSignature",
  "requestControls",
  "contextSnapshot",
] as const;

// Signature fields nested inside assistant content blocks (thinking/text).
const UNUSED_ASSISTANT_BLOCK_FIELDS = ["thinkingSignature", "textSignature"] as const;

/** Structured tool inputs the UI reads without opening "Show full input": keep them whole. */
const TOOL_INPUT_DEFER_EXEMPT: Record<string, true> = {
  ask: true, hub: true, new_session: true, send_to_session: true, show_image: true, todo: true,
};
/** Structured tool results parsed directly by cards, galleries and chat links: keep them whole. */
const TOOL_RESULT_DEFER_EXEMPT: Record<string, true> = {
  ask: true, new_session: true, send_to_session: true, show_image: true, todo: true,
};

function isToolNamed(toolName: string | undefined, names: Record<string, true>): boolean {
  if (!toolName) return false;
  const lower = toolName.toLowerCase();
  if (names[lower] === true) return true;
  const dot = lower.lastIndexOf(".");
  return dot >= 0 && names[lower.slice(dot + 1)] === true;
}

/** Cut strings over TOOL_ARG_DEFER_CHARS in a tool call's JSON input tree to a display prefix. */
function deferToolInputValue(value: unknown): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    return value.length > TOOL_ARG_DEFER_CHARS
      ? { value: value.slice(0, TOOL_BODY_DEFER_PREFIX_CHARS), changed: true }
      : { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    let out: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const next = deferToolInputValue(value[i]);
      if (!next.changed) continue;
      changed = true;
      if (!out) out = value.slice();
      out[i] = next.value;
    }
    return changed ? { value: out!, changed: true } : { value, changed: false };
  }
  if (isRecord(value)) {
    let changed = false;
    let out: Record<string, unknown> | null = null;
    for (const [key, item] of Object.entries(value)) {
      const next = deferToolInputValue(item);
      if (!next.changed) continue;
      changed = true;
      if (!out) out = { ...value };
      out[key] = next.value;
    }
    return changed ? { value: out!, changed: true } : { value, changed: false };
  }
  return { value, changed: false };
}

/** Defer a large tool result's text blocks and details.diff/patch to a display prefix. */
function deferToolResultBody(message: ToolResultMessage): ToolResultMessage {
  if (isToolNamed(message.toolName, TOOL_RESULT_DEFER_EXEMPT)) return message;
  const rawContent: unknown = message.content;
  let content: ToolResultMessage["content"] = message.content;
  let contentChanged = false;
  if (typeof rawContent === "string") {
    if (rawContent.length > TOOL_RESULT_DEFER_CHARS) {
      content = [{ type: "text", text: rawContent.slice(0, TOOL_BODY_DEFER_PREFIX_CHARS), deferred: true }];
      contentChanged = true;
    }
  } else if (Array.isArray(content)) {
    let out: ToolResultMessage["content"] | null = null;
    for (let i = 0; i < content.length; i++) {
      const block = content[i];
      if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string" && block.text.length > TOOL_RESULT_DEFER_CHARS) {
        if (!out) out = content.slice();
        out[i] = { ...block, text: block.text.slice(0, TOOL_BODY_DEFER_PREFIX_CHARS), deferred: true };
        contentChanged = true;
      }
    }
    if (out) content = out;
  }
  let details = message.details;
  let detailsChanged = false;
  if (isRecord(details)) {
    let out: Record<string, unknown> | null = null;
    for (const key of ["diff", "patch"] as const) {
      const value = details[key];
      if (typeof value === "string" && value.length > TOOL_RESULT_DEFER_CHARS) {
        if (!out) out = { ...details };
        out[key] = value.slice(0, TOOL_BODY_DEFER_PREFIX_CHARS);
        detailsChanged = true;
      }
    }
    if (out) details = out;
  }
  if (!contentChanged && !detailsChanged) return message;
  const deferred: ToolResultMessage = { ...message };
  if (contentChanged && Array.isArray(content)) deferred.content = content;
  if (detailsChanged) {
    deferred.details = details;
    deferred.deferredDetails = true;
  }
  return deferred;
}

/** The show_image calls and their results on a selected branch, for the gallery's light read. */
function filterShownImageEntries(entries: SessionEntry[]): SessionEntry[] {
  const callIds = new Set<string>();
  const calls = new Set<SessionEntry>();
  for (const entry of entries) {
    if (entry.type !== "message" || !isRecord(entry.message)) continue;
    const message = normalizeToolCalls(entry.message);
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    let hasShown = false;
    for (const block of message.content) {
      if (block.type === "toolCall" && block.toolName === "show_image" && typeof block.toolCallId === "string") {
        callIds.add(block.toolCallId);
        hasShown = true;
      }
    }
    if (hasShown) calls.add(entry);
  }
  return entries.filter((entry) => {
    if (calls.has(entry)) return true;
    if (entry.type !== "message" || !isRecord(entry.message)) return false;
    const message = entry.message;
    return message.role === "toolResult" && typeof message.toolCallId === "string" && callIds.has(message.toolCallId);
  });
}

function stripUnusedAssistantFields(message: AgentMessage): AgentMessage {
  if (message.role !== "assistant") return message;
  const record = message as unknown as Record<string, unknown>;
  const hasMessageFields = UNUSED_ASSISTANT_MESSAGE_FIELDS.some((field) => record[field] !== undefined);
  const content = Array.isArray(message.content) ? message.content : null;
  const hasBlockFields = content?.some((block) => {
    const b = block as unknown as Record<string, unknown>;
    return (
      b !== null &&
      typeof b === "object" &&
      UNUSED_ASSISTANT_BLOCK_FIELDS.some((field) => b[field] !== undefined)
    );
  });
  if (!hasMessageFields && !hasBlockFields) return message;
  const stripped = { ...record };
  for (const field of UNUSED_ASSISTANT_MESSAGE_FIELDS) delete stripped[field];
  if (content && hasBlockFields) {
    stripped.content = content.map((block) => {
      const b = block as unknown as Record<string, unknown>;
      if (b === null || typeof b !== "object") return block;
      if (UNUSED_ASSISTANT_BLOCK_FIELDS.every((field) => b[field] === undefined)) return block;
      const copy = { ...b };
      for (const field of UNUSED_ASSISTANT_BLOCK_FIELDS) delete copy[field];
      return copy;
    });
  }
  return stripped as unknown as AgentMessage;
}

/** Message content with every image replaced by a `/api/media/<sha256>` URL. */
function messageImagesAsUrls(message: AgentMessage): AgentMessage {
  if (message.role !== "toolResult" && message.role !== "user" && message.role !== "custom" && message.role !== "developer") return message;
  const content = toolResultContentAsUrls(message.content);
  return content === message.content ? message : ({ ...message, content } as AgentMessage);
}

function compactionUiMessage(entry: CompactionEntry, active: boolean): CustomMessage {
  return {
    role: "custom",
    customType: "compaction",
    content: active ? entry.summary : SUPERSEDED_COMPACTION_SUMMARY,
    display: true,
    details: {
      tokensBefore: entry.tokensBefore,
      ...(entry.tokensAfter !== undefined ? { tokensAfter: entry.tokensAfter } : {}),
      ...(entry.method !== undefined ? { method: entry.method } : {}),
      firstKeptEntryId: entry.firstKeptEntryId,
    },
    timestamp: parseEntryTimestamp(entry.timestamp),
  };
}

// Convert a session entry on the active branch into a UI message.
// Returns null for entries that do not map to chat history (metadata, non-message types).
export function entryToUiMessage(
  entry: SessionEntry,
  options: { deferThinking?: boolean; deferToolResultImages?: boolean; deferToolBodies?: boolean; origin?: MessageOrigin },
): AgentMessage | null {
  switch (entry.type) {
    case "message": {
      // Imports and hand-edits can produce message entries whose `message`
      // object is missing; skip them like any other unmappable entry instead
      // of crashing every reader of the file.
      if (!isRecord(entry.message)) return null;
      const nativeMessage = { ...entry.message };
      delete (nativeMessage as Record<string, unknown>).origin;
      const raw = isClientMessageId(entry.clientMessageId) ? { ...nativeMessage, clientMessageId: entry.clientMessageId } : nativeMessage;
      // omp-only roles are folded into displayable custom messages so the
      // existing role-keyed UI renders them without new components.
      if (raw.role === "developer") {
        // Passive tool context is display-only: it rides on its tool card
        // (collectToolResults), never as a row or in copied transcripts.
        const passive = raw.passiveToolContext === true;
        return {
          role: "custom",
          customType: passive ? PASSIVE_TOOL_CONTEXT : "developer",
          content: options.deferToolResultImages ? toolResultContentAsUrls(raw.content) : raw.content,
          display: !passive,
          timestamp: normalizeMessageTimestamp(raw.timestamp),
        };
      }
      if (raw.role === "pythonExecution") {
        const output = raw.output ? `\n\`\`\`\n${raw.output}\n\`\`\`` : "\n(no output)";
        const status = raw.cancelled
          ? "\n(execution cancelled)"
          : raw.exitCode ? `\nExecution failed with code ${raw.exitCode}` : "";
        return {
          role: "custom",
          customType: "python-execution",
          content: `Ran Python:\n\`\`\`python\n${raw.code}\n\`\`\`${output}${status}`,
          display: true,
          timestamp: normalizeMessageTimestamp(raw.timestamp),
        };
      }
      if (raw.role === "fileMention") {
        // Guard against shape-malformed entries (missing/non-array `files`)
        // the same way the loader tolerates bad lines: one bad entry must not
        // 500 the entire session view.
        const files = Array.isArray(raw.files)
          ? (raw.files as unknown[]).filter((f): f is { path: string } =>
              !!f && typeof f === "object" && typeof (f as { path?: unknown }).path === "string")
          : [];
        return {
          role: "custom",
          customType: "file-mention",
          content: `Attached file${files.length === 1 ? "" : "s"}:\n${files.map((f) => `- ${f.path}`).join("\n")}`,
          display: true,
          timestamp: normalizeMessageTimestamp(raw.timestamp),
        };
      }
      const normalized = options.deferToolResultImages
        ? messageImagesAsUrls(normalizeToolCalls(raw))
        : normalizeToolCalls(raw);
      const message = stripUnusedAssistantFields(stripToolResultDetails(normalized));
      const displayMessage = options.origin && message.role === "user" ? { ...message, origin: options.origin } : message;
      if (displayMessage.role === "toolResult") {
        return withNormalizedTimestamp(options.deferToolBodies ? deferToolResultBody(displayMessage) : displayMessage);
      }
      if (displayMessage.role !== "assistant") return withNormalizedTimestamp(displayMessage);
      if (!options.deferThinking && !options.deferToolBodies) return withNormalizedTimestamp(displayMessage);
      // Guard like the loader does for bad lines: normalizeToolCalls passes
      // non-array content through unchanged, so a string-content assistant
      // entry must not 500 the whole context route.
      if (!Array.isArray(displayMessage.content)) return withNormalizedTimestamp(displayMessage);
      let contentChanged = false;
      const content = displayMessage.content.map((block) => {
        let next = block;
        if (options.deferThinking && next.type === "thinking" && typeof next.thinking === "string" && next.thinking.trim() !== "") {
          next = { ...next, thinking: "", deferred: true };
        }
        if (options.deferToolBodies && next.type === "toolCall") {
          const toolCall = next as ToolCallContent;
          if (!isToolNamed(toolCall.toolName, TOOL_INPUT_DEFER_EXEMPT) && isRecord(toolCall.input)) {
            const deferredInput = deferToolInputValue(toolCall.input);
            if (deferredInput.changed) {
              next = { ...toolCall, input: deferredInput.value as Record<string, unknown>, deferredInput: true };
            }
          }
        }
        if (next !== block) contentChanged = true;
        return next;
      });
      if (!contentChanged) return withNormalizedTimestamp(displayMessage);
      return withNormalizedTimestamp({ ...displayMessage, content });
    }
    case "branch_summary":
      if (!entry.summary) return null;
      return {
        role: "user",
        content: `*The conversation briefly explored another branch and returned with this summary:*\n\n${entry.summary}`,
        timestamp: parseEntryTimestamp(entry.timestamp),
        branchSummary: true,
      };
    case "custom_message":
      return {
        role: "custom",
        customType: entry.customType,
        content: options.deferToolResultImages ? toolResultContentAsUrls(entry.content) : entry.content,
        display: entry.display,
        details: entry.details,
        timestamp: parseEntryTimestamp(entry.timestamp),
        ...(isClientMessageId(entry.clientMessageId) ? { clientMessageId: entry.clientMessageId } : {}),
        ...(entry.attribution === "user" || entry.attribution === "agent" ? { attribution: entry.attribution } : {}),
      };
    default:
      // model_change, thinking_level_change, service_tier_change, label,
      // title_change, session_init, ttsr_injection, mode_change, custom,
      // session_info: metadata entries with no chat rendering.
      return null;
  }
}
