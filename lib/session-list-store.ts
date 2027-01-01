import { readLock, subscribeLock } from "./lock-store";
import type { RunningRpcSession } from "./rpc-manager";
import type { SessionInfo } from "./types";

/**
 * The session list as the sidebar last received it, shared with the session
 * tabs and the command palette. The sidebar stays the only fetcher of
 * `/api/sessions` and publishes here after every live answer and every running
 * frame; nothing in this module talks to the server.
 */

export type SessionListSource = "none" | "cache" | "live";

export interface SessionListSnapshot {
  sessions: SessionInfo[];
  runningSessionIds: string[];
  runningSessions: RunningRpcSession[];
  /** Agent tools are off, so pending wake-ups shown in `sessions` are paused (only set by a live list). */
  wakeupsPaused?: boolean;
  /** Where `sessions` came from: nothing yet, this browser's cache, or the server. */
  source: SessionListSource;
  /** When the server produced these rows (the cache's save time for cached rows); null before that. */
  fetchedAt: number | null;
}

const EMPTY: SessionListSnapshot = { sessions: [], runningSessionIds: [], runningSessions: [], source: "none", fetchedAt: null };

let current = EMPTY;
const listeners = new Set<() => void>();
/** `current` without the sessions the lock hides, kept so that readers see one object until either changes. */
let shown: { from: SessionListSnapshot; ids: ReadonlySet<string>; list: SessionListSnapshot } | null = null;

export function readSessionList(): SessionListSnapshot {
  const { locked, ids } = readLock();
  if (!locked) return current;
  if (shown?.from !== current || shown.ids !== ids) {
    shown = {
      from: current,
      ids,
      list: {
        ...current,
        sessions: current.sessions.filter((session) => !ids.has(session.id)),
        runningSessionIds: current.runningSessionIds.filter((id) => !ids.has(id)),
        runningSessions: current.runningSessions.filter((session) => !ids.has(session.id)),
      },
    };
  }
  return shown.list;
}

export function subscribeSessionList(listener: () => void): () => void {
  listeners.add(listener);
  const unsubscribeLock = subscribeLock(listener);
  return () => {
    listeners.delete(listener);
    unsubscribeLock();
  };
}

/** Replaces the given fields; the others keep their value. Publishing `source: "live"` stamps `fetchedAt` unless given. */
export function publishSessionList(update: Partial<SessionListSnapshot>): void {
  const next: SessionListSnapshot = { ...current, ...update };
  if (update.source === "live" && update.fetchedAt === undefined) next.fetchedAt = Date.now();
  if (update.source === "none") next.fetchedAt = null;
  current = next;
  for (const listener of listeners) listener();
}

export function resetSessionListStoreForTests(): void {
  current = EMPTY;
}
