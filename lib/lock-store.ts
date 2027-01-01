"use client";

import { useSyncExternalStore } from "react";
import { foldedHostProjectKey } from "./project-ordering";
import { setSessionCacheHidden } from "./session-cache";
import type { LockErrorCode, LockRequest, LockStatus, LockSummary } from "./session-lock-types";
import type { SessionInfo } from "./types";
import { workspaceMarkKeys, type MarkedPlace } from "./workspace-mark";

/**
 * The session lock as this browser shows it (docs/specs/2027-01-01-session-lock-design.md, "Browser").
 *
 * The server decides what a locked browser may read; this store keeps the page in step with that answer: it remembers
 * the lock across reloads and tabs, locks on time by itself, and drops list answers that belong to the other state.
 */

/** localStorage, shared by this browser's tabs: `{ configured, unlocked, deadline, ids, locking? }`. */
export const LOCK_STORAGE_KEY = "omp-web:lock";
const TOUCH_INTERVAL_MS = 60_000;
const RETRY_LOCK_MS = 5_000;
const REQUEST_TIMEOUT_MS = 15_000;
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

export interface LockView {
  /** A PIN is set. */
  configured: boolean;
  /** Protected sessions are hidden in this browser. */
  locked: boolean;
  autoLockMinutes: number | null;
  /** Every protected session, known while locked too. */
  ids: ReadonlySet<string>;
  /** Sessions with a mark of their own, and marked workspaces (`workspaceMarkKeys`). Both empty while locked. */
  sessions: ReadonlySet<string>;
  workspaces: ReadonlySet<string>;
  /** Protected sessions working now, and how many of them wait for an answer. */
  working: number;
  waiting: number;
  /** Bumped at every lock and unlock, and when the server confirms a lock: a list read in an earlier epoch may be of
   *  the other state, and the lists are read again. */
  epoch: number;
}

export type LockResult =
  | { ok: true; status: LockStatus }
  | { ok: false; code: LockErrorCode | "failed"; message: string };

interface StoredLock {
  configured: boolean;
  unlocked: boolean;
  deadline: number | null;
  ids: string[];
  /** A lock the server has not confirmed yet. */
  locking?: true;
}

const NONE: ReadonlySet<string> = new Set();
const INITIAL: LockView = {
  configured: false, locked: false, autoLockMinutes: null, ids: NONE, sessions: NONE, workspaces: NONE,
  working: 0, waiting: 0, epoch: 0,
};

let view = INITIAL;
/** When the unlocked page locks by itself; null while locked or with no auto-lock. */
let deadline: number | null = null;
/** This browser asked to lock and the server has not said it did. */
let pending = false;
/** The workspace marks as last seen unlocked: the server sends none while locked, the page still has to leave them. */
let hiddenKeys: ReadonlySet<string> = NONE;
let pinWaitEnd = 0;
let lastTouch = 0;
let started = false;
let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let refreshing: Promise<void> | null = null;
/** The epoch each list was last read again in after a dropped answer. */
const rereadEpochs: { sessions?: number; projects?: number } = {};
const listeners = new Set<() => void>();

function readStored(raw: string | null): StoredLock | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as StoredLock;
    return Array.isArray(value.ids) ? value : null;
  } catch {
    return null;
  }
}

function readStorage(): StoredLock | null {
  try {
    return readStored(localStorage.getItem(LOCK_STORAGE_KEY));
  } catch {
    // Storage blocked: the first list answer says whether this browser is locked.
    return null;
  }
}

function persist(): void {
  try {
    const stored: StoredLock = {
      configured: view.configured, unlocked: !view.locked, deadline, ids: [...view.ids],
      ...(pending ? { locking: true as const } : {}),
    };
    localStorage.setItem(LOCK_STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // Storage blocked: the server's answers still apply, only the other tabs and a reload start without them.
  }
}

function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a === b || (a.size === b.size && [...a].every((id) => b.has(id)));
}

function commit(next: Omit<LockView, "epoch">, confirmed = false): void {
  const flipped = next.locked !== view.locked;
  const idsChanged = !sameIds(view.ids, next.ids);
  if (
    !flipped && !confirmed && !idsChanged && next.configured === view.configured
    && next.autoLockMinutes === view.autoLockMinutes && next.working === view.working && next.waiting === view.waiting
    && sameIds(view.sessions, next.sessions) && sameIds(view.workspaces, next.workspaces)
  ) return;
  view = {
    ...next,
    ids: idsChanged ? next.ids : view.ids,
    epoch: view.epoch + (flipped || confirmed ? 1 : 0),
  };
  // Before the listeners: what they write or read next must already be refused.
  if (view.locked && (flipped || idsChanged)) void setSessionCacheHidden(view.ids, flipped);
  else if (!view.locked && flipped) void setSessionCacheHidden(null);
  for (const listener of listeners) listener();
}

function schedule(): void {
  clearTimeout(deadlineTimer);
  if (view.locked || deadline === null) return;
  deadlineTimer = setTimeout(expire, Math.max(0, deadline - Date.now()));
}

/** Hides everything now, without waiting for the server. */
function lockLocally(): void {
  deadline = null;
  commit({ ...view, locked: true, sessions: NONE, workspaces: NONE, working: 0, waiting: 0 });
  persist();
  schedule();
}

/** The deadline passed (also while the page slept): lock, then ask the server, which has the last word. */
function expire(): void {
  if (view.locked || deadline === null || deadline > Date.now()) return;
  // Another tab may have used the session since: its `storage` event can still be on its way.
  const stored = readStorage();
  if (stored?.configured && stored.unlocked && (stored.deadline === null || stored.deadline > Date.now())) {
    deadline = stored.deadline;
    schedule();
    return;
  }
  lockLocally();
  void refreshLockStatus();
}

/** Takes the server's whole state: the answer to `GET /api/lock` or to a `POST`. */
function applyStatus(status: LockStatus): void {
  const locked = status.configured && !status.unlocked;
  let confirmed = false;
  if (pending) {
    // Our lock has not reached the server yet; nothing may undo it.
    if (status.configured && !locked) return;
    pending = false;
    confirmed = true;
  }
  deadline = !locked && status.configured && status.remainingMs !== null ? Date.now() + Math.max(status.remainingMs, 1_000) : null;
  if (!locked) hiddenKeys = new Set(status.workspaces);
  commit({
    configured: status.configured, locked, autoLockMinutes: status.autoLockMinutes,
    ids: new Set(status.ids), sessions: new Set(status.sessions), workspaces: new Set(status.workspaces),
    working: status.working, waiting: status.waiting,
  }, confirmed);
  persist();
  schedule();
}

/** A `lock` frame of the `running` channel. One that would unlock a locked page may be older than the lock, so the
 *  server is asked again. */
export function applyLockFrame(status: LockStatus): void {
  start();
  if (view.locked && status.configured && status.unlocked) void refreshLockStatus();
  else applyStatus(status);
}

/**
 * Whether a `/api/sessions` or `/api/projects` answer that left in `epoch` may be shown. A false one is dropped and,
 * once `refreshLockStatus` settles, read again. An answer from a locked server locks the page first.
 */
export function matchLockAnswer(summary: LockSummary | undefined, epoch: number): boolean {
  start();
  if (!summary) return true;
  if (epoch !== view.epoch) return false;
  if (summary.configured && summary.unlocked && view.locked) {
    void refreshLockStatus();
    return false;
  }
  const locked = summary.configured && !summary.unlocked;
  if (locked) deadline = null;
  else hiddenKeys = new Set(summary.workspaces);
  commit({
    configured: summary.configured, locked, autoLockMinutes: summary.autoLockMinutes,
    ids: new Set(summary.ids), sessions: new Set(summary.sessions), workspaces: new Set(summary.workspaces),
    working: view.working, waiting: view.waiting,
  });
  persist();
  schedule();
  return true;
}

/**
 * `GET /api/sessions` for the readers beside the sidebar, by the same rule as its own reads: an answer of the other
 * state is settled and read once more. Null without a matching answer; rejects like `fetch`.
 */
export async function fetchSessions(query = ""): Promise<SessionInfo[] | null> {
  start();
  for (let attempt = 0; attempt < 2; attempt++) {
    const epoch = view.epoch;
    const response = await fetch(`/api/sessions${query}`);
    if (!response.ok) return null;
    const data = await response.json() as { sessions?: SessionInfo[]; lock?: LockSummary };
    if (matchLockAnswer(data.lock, epoch)) return data.sessions ?? [];
    await refreshLockStatus();
  }
  return null;
}

/** `fetch` of `/api/lock` that gives up: a stalled lock is sent again, and nobody waits on a stalled status. */
async function lockFetch<T>(init: RequestInit, read: (response: Response) => Promise<T>): Promise<T> {
  // Not AbortSignal.timeout: older browsers lack it.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await read(await fetch("/api/lock", { ...init, signal: controller.signal }));
  } finally {
    clearTimeout(timer);
  }
}

export function refreshLockStatus(): Promise<void> {
  start();
  if (refreshing) return refreshing;
  const epoch = view.epoch;
  refreshing = lockFetch({}, async (response) => {
    if (!response.ok) return;
    const status = await response.json() as LockStatus;
    // A lock or unlock since the question makes the answer old.
    if (epoch === view.epoch) applyStatus(status);
  })
    .catch(() => undefined)
    .finally(() => { refreshing = null; });
  return refreshing;
}

/**
 * For a list whose answer `matchLockAnswer` dropped, read in `epoch`: settles the state, then `read`s again, once per
 * epoch and list. A change of the state reads the lists again by itself, and so does the confirmation of a lock that
 * is still being sent.
 */
export function rereadLockedList(list: "sessions" | "projects", epoch: number, read: () => void): void {
  if (pending) return;
  void refreshLockStatus().then(() => {
    if (pending || view.epoch !== epoch || rereadEpochs[list] === epoch) return;
    rereadEpochs[list] = epoch;
    read();
  });
}

async function post(request: LockRequest): Promise<LockResult> {
  try {
    return await lockFetch({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      // A lock tapped just before the tab closes still arrives.
      keepalive: true,
    }, async (response): Promise<LockResult> => {
      const body = await response.json() as LockStatus & { error?: string; code?: LockErrorCode; retryAfterMs?: number };
      if (response.ok) return { ok: true, status: body };
      if (body.retryAfterMs) pinWaitEnd = Date.now() + body.retryAfterMs;
      return { ok: false, code: body.code ?? "failed", message: body.error ?? `HTTP ${response.status}` };
    });
  } catch (error) {
    return { ok: false, code: "failed", message: error instanceof Error ? error.message : String(error) };
  }
}

/** Every op but `lock` (see `lockNow`). */
export async function lockRequest(request: Exclude<LockRequest, { op: "lock" }>): Promise<LockResult> {
  start();
  const epoch = view.epoch;
  const result = await post(request);
  if (!result.ok) {
    if (result.code === "session_locked" || result.code === "no_pin" || result.code === "pin_exists") void refreshLockStatus();
    return result;
  }
  if (request.op === "setup" || request.op === "unlock") {
    // The user's newest word: it also ends a lock that is still being sent.
    pending = false;
    lastTouch = Date.now();
    applyStatus(result.status);
  } else if (epoch === view.epoch) {
    applyStatus(result.status);
  }
  return result;
}

async function sendLock(): Promise<void> {
  clearTimeout(retryTimer);
  if (!pending) return;
  const result = await post({ op: "lock" });
  if (!pending) return;
  if (result.ok) applyStatus(result.status);
  else if (result.code === "no_pin") {
    pending = false;
    void refreshLockStatus();
  } else retryTimer = setTimeout(() => void sendLock(), RETRY_LOCK_MS);
}

/** Locks at once; the server is told until it answers. */
export function lockNow(): void {
  start();
  if (!view.configured) return;
  pending = true;
  lockLocally();
  void sendLock();
}

/** Milliseconds until the server checks a PIN again; 0 when it does now. */
export function pinWaitRemaining(): number {
  return Math.max(0, pinWaitEnd - Date.now());
}

function onActivity(): void {
  // A page that slept past its deadline locks before this input does anything.
  expire();
  if (!view.configured || view.locked || view.autoLockMinutes === null) return;
  if (Date.now() - lastTouch < TOUCH_INTERVAL_MS) return;
  lastTouch = Date.now();
  void lockRequest({ op: "touch" });
}

/** Another tab of this browser locked, unlocked or used the session. */
function onStorage(event: StorageEvent): void {
  if (event.key !== LOCK_STORAGE_KEY) return;
  const stored = readStored(event.newValue);
  if (!stored) return;
  const locked = stored.configured && !stored.unlocked;
  const confirmed = pending && locked && !stored.locking;
  pending = locked && stored.locking === true;
  deadline = locked ? null : stored.deadline;
  commit({
    ...view,
    configured: stored.configured, locked, ids: new Set(stored.ids),
    ...(locked ? { sessions: NONE, workspaces: NONE, working: 0, waiting: 0 } : null),
  }, confirmed);
  schedule();
}

/** What an earlier page left: applied before anything is read from the cache or drawn. */
function restore(): void {
  const stored = readStorage();
  if (!stored) return;
  pending = stored.locking === true;
  const expired = stored.unlocked && stored.deadline !== null && stored.deadline <= Date.now();
  const locked = stored.configured && (!stored.unlocked || expired);
  deadline = locked ? null : stored.deadline;
  view = { ...view, configured: stored.configured, locked, ids: new Set(stored.ids) };
  if (locked) void setSessionCacheHidden(view.ids, expired);
  if (expired) {
    persist();
    void refreshLockStatus();
  } else if (pending) {
    void sendLock();
  }
  schedule();
}

function start(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  restore();
  window.addEventListener("storage", onStorage);
  // Registered before the page's own resume handlers, so an overdue lock comes before their reads.
  window.addEventListener("pageshow", expire);
  document.addEventListener("visibilitychange", expire);
  for (const type of ACTIVITY_EVENTS) window.addEventListener(type, onActivity, { capture: true, passive: true });
}

export function readLock(): LockView {
  start();
  return view;
}

export function subscribeLock(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The epoch to hand `matchLockAnswer` with the answer of a list read that starts now. */
export function lockEpoch(): number {
  return readLock().epoch;
}

export function useLock(): LockView {
  return useSyncExternalStore(subscribeLock, readLock, readLock);
}

/** A session this browser must not show now. */
export function isHidden(sessionId: string | null | undefined): boolean {
  const { locked, ids } = readLock();
  return locked && !!sessionId && ids.has(sessionId);
}

/** A workspace this browser must not show now. */
export function isHiddenPlace(place: MarkedPlace): boolean {
  return readLock().locked && workspaceMarkKeys(place).some((key) => hiddenKeys.has(key));
}

/** A folder inside a hidden workspace or one of its worktrees. `shownRoots` are the listed workspaces: the longest
 *  known root containing the folder decides, so a separate project inside a protected folder is its own. */
export function isHiddenFolder(hostId: string | undefined, path: string | null | undefined, shownRoots: readonly string[] = []): boolean {
  if (!path || !readLock().locked || hiddenKeys.size === 0) return false;
  const target = foldedHostProjectKey(hostId, path);
  const within = (root: string) => {
    const slash = root.lastIndexOf("/");
    return target === root || target.startsWith(`${root}/`) || target.startsWith(`${root}-worktrees/`)
      || target.startsWith(`${root.slice(0, slash)}/.${root.slice(slash + 1)}_worktrees/`);
  };
  let hidden = -1;
  for (const key of hiddenKeys) if (key.length > hidden && within(key)) hidden = key.length;
  return hidden >= 0 && !shownRoots.some((root) => {
    const key = foldedHostProjectKey(hostId, root);
    return key.length > hidden && within(key);
  });
}

export function resetLockStoreForTests(): void {
  clearTimeout(deadlineTimer);
  clearTimeout(retryTimer);
  if (started && typeof window !== "undefined") {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("pageshow", expire);
    document.removeEventListener("visibilitychange", expire);
    for (const type of ACTIVITY_EVENTS) window.removeEventListener(type, onActivity, { capture: true });
  }
  view = INITIAL;
  deadline = null;
  pending = false;
  hiddenKeys = NONE;
  pinWaitEnd = 0;
  lastTouch = 0;
  started = false;
  refreshing = null;
  delete rereadEpochs.sessions;
  delete rereadEpochs.projects;
  listeners.clear();
  void setSessionCacheHidden(null);
}
