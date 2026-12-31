import { randomUUID } from "node:crypto";
import { existsSync } from "fs";
import { join } from "path";
import { Database } from "bun:sqlite";
import { getAgentDir } from "../omp/paths";
import { openSharedSqlite } from "../shared-sqlite";
import type { SessionWakeup } from "../types";

/**
 * Server-only store of the wake-ups sessions set for themselves: `<agent dir>/omp-web/wakeups.sqlite`.
 * Every omp-web sharing the agent directory shares it, so a row is claimed before it is sent, a claim whose
 * owner is gone is taken over after CLAIM_MS, and one too old for the outbox to remember is never sent again.
 * Reading never creates the file: a list, delete or move in an agent dir without wake-ups leaves none behind.
 */

export const MAX_PENDING_PER_SESSION = 10;
export const MAX_SENT_PER_DAY = 48;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Sent rows stay this long: they count towards the daily limit. */
export const KEEP_SENT_MS = 2 * DAY_MS;
/** A claim this old is free to take: the server that made it stopped before the row was sent or released. */
export const CLAIM_MS = 2 * 60 * 1000;
/** A claim this old is marked sent without a send: the outbox kept its receipt for 8 days, so a send could start a second turn. */
export const STALE_CLAIM_MS = 7 * DAY_MS;

export interface Wakeup {
  id: string;
  sessionId: string;
  /** The tool call that made it: the same call again answers this row instead of adding one. */
  requestId: string | null;
  /** Epoch ms. The planned time, kept when the user triggered the wake-up early. */
  dueAt: number;
  /** Epoch ms. */
  createdAt: number;
  note: string;
  /** 1 when the session's omp ran with an advisor when the wake-up was set, 0 when not, null when unknown. */
  advisor: number | null;
  /** The user asked for it now. */
  early: boolean;
  claimedAt: number | null;
  sentAt: number | null;
}

export type AddWakeupResult = { kind: "added" | "existing"; wakeup: Wakeup } | { kind: "limit" } | { kind: "daily" };

declare global {
  var __ompWakeupStore: { path: string; db: Database } | undefined;
  var __ompWakeupStoreListeners: Set<() => void> | undefined;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS wakeups (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, request_id TEXT, due_at INTEGER NOT NULL, created_at INTEGER NOT NULL, note TEXT NOT NULL, advisor INTEGER, early INTEGER NOT NULL DEFAULT 0, claimed_at INTEGER, claim_id TEXT, sent_at INTEGER, UNIQUE (session_id, request_id));
CREATE INDEX IF NOT EXISTS wakeups_session_sent ON wakeups (session_id, sent_at);
`;

function transaction<T>(db: Database, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

const storeDir = (): string => join(getAgentDir(), "omp-web");
const storePath = (): string => join(storeDir(), "wakeups.sqlite");

/** The store for the current agent directory; reopened when PI_CODING_AGENT_DIR changes. */
function db(): Database {
  const dir = storeDir();
  const path = storePath();
  const cached = globalThis.__ompWakeupStore;
  if (cached?.path === path) return cached.db;
  const database = openSharedSqlite(dir, path, { ownerOnly: true });
  try {
    transaction(database, () => database.exec(SCHEMA));
  } catch (error) {
    database.close(true);
    throw error;
  }
  // Only a working store replaces the cached one; a failed open leaves it usable.
  closeWakeupStore();
  globalThis.__ompWakeupStore = { path, db: database };
  return database;
}

/**
 * The store only if this agent directory has one: a list, delete or move must not create (and on Windows
 * hold open) a store nobody set a wake-up in. A file that exists but cannot be opened still throws.
 */
function existingDb(): Database | undefined {
  const path = storePath();
  return globalThis.__ompWakeupStore?.path === path || existsSync(path) ? db() : undefined;
}

/** Closes the cached store. `close(true)` finalizes the statements still alive: without it the file stays open until GC, and Windows keeps it locked. */
export function closeWakeupStore(): void {
  globalThis.__ompWakeupStore?.db.close(true);
  globalThis.__ompWakeupStore = undefined;
}

type WakeupRow = {
  id: string;
  session_id: string;
  request_id: string | null;
  due_at: number;
  created_at: number;
  note: string;
  advisor: number | null;
  early: number;
  claimed_at: number | null;
  sent_at: number | null;
};

const COLUMNS = "id, session_id, request_id, due_at, created_at, note, advisor, early, claimed_at, sent_at";
/** Soonest first; the other two keep the order stable when two wake-ups share a time. */
const ORDER = " ORDER BY due_at, created_at, id";

const toWakeup = (row: WakeupRow): Wakeup => ({
  id: row.id,
  sessionId: row.session_id,
  requestId: row.request_id,
  dueAt: row.due_at,
  createdAt: row.created_at,
  note: row.note,
  advisor: row.advisor,
  early: row.early === 1,
  claimedAt: row.claimed_at,
  sentAt: row.sent_at,
});

const toSessionWakeup = ({ id, dueAt, createdAt, note }: Wakeup): SessionWakeup => ({ id, dueAt, createdAt, note });

const listeners = (): Set<() => void> => (globalThis.__ompWakeupStoreListeners ??= new Set());

/** Called after every change a page can see (a wake-up added, sent, triggered, cancelled, moved or removed). */
export function onWakeupStoreChange(listener: () => void): () => void {
  const set = listeners();
  set.add(listener);
  return () => { set.delete(listener); };
}

function changed(): void {
  for (const listener of listeners()) {
    try {
      listener();
    } catch (error) {
      console.warn(`[omp-web] wake-ups: a change listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function pruneSent(db: Database, now: number): void {
  db.prepare("DELETE FROM wakeups WHERE sent_at IS NOT NULL AND sent_at < ?").run(now - KEEP_SENT_MS);
}

/**
 * One transaction, so the limits count what the add sees and two servers adding the same request meet the
 * unique key: the second finds the first's row and answers it.
 */
export function addWakeup(input: { sessionId: string; requestId?: string | null; dueAt: number; note: string; advisor: boolean | null; now?: number }): AddWakeupResult {
  const d = db();
  const now = input.now ?? Date.now();
  const requestId = input.requestId ?? null;
  const advisor = input.advisor === null ? null : input.advisor ? 1 : 0;
  const result = transaction(d, (): AddWakeupResult => {
    const existing = requestId === null ? undefined : d.prepare<WakeupRow, [string, string]>(`SELECT ${COLUMNS} FROM wakeups WHERE session_id = ? AND request_id = ?`).get(input.sessionId, requestId);
    if (existing) return { kind: "existing", wakeup: toWakeup(existing) };
    pruneSent(d, now);
    const { pending } = d.prepare<{ pending: number }, [string]>("SELECT COUNT(*) AS pending FROM wakeups WHERE session_id = ? AND sent_at IS NULL").get(input.sessionId)!;
    if (pending >= MAX_PENDING_PER_SESSION) return { kind: "limit" };
    const { sentToday } = d.prepare<{ sentToday: number }, [string, number]>("SELECT COUNT(*) AS sentToday FROM wakeups WHERE session_id = ? AND sent_at > ?").get(input.sessionId, now - DAY_MS)!;
    if (sentToday >= MAX_SENT_PER_DAY) return { kind: "daily" };
    const id = randomUUID();
    d.prepare(`INSERT INTO wakeups (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL)`).run(id, input.sessionId, requestId, input.dueAt, now, input.note, advisor);
    return {
      kind: "added",
      wakeup: { id, sessionId: input.sessionId, requestId, dueAt: input.dueAt, createdAt: now, note: input.note, advisor, early: false, claimedAt: null, sentAt: null },
    };
  });
  if (result.kind === "added") changed();
  return result;
}

/** The wake-up a tool call already made, sent or not; a replay of that call answers it instead of adding one. */
export function findWakeupByRequest(sessionId: string, requestId: string): Wakeup | undefined {
  const row = existingDb()?.prepare<WakeupRow, [string, string]>(`SELECT ${COLUMNS} FROM wakeups WHERE session_id = ? AND request_id = ?`).get(sessionId, requestId);
  return row ? toWakeup(row) : undefined;
}

/** Pending rows (not sent yet), soonest first; every session's when `sessionId` is left out. */
export function listPendingWakeups(sessionId?: string): Wakeup[] {
  const d = existingDb();
  if (!d) return [];
  const rows = sessionId === undefined
    ? d.prepare<WakeupRow, []>(`SELECT ${COLUMNS} FROM wakeups WHERE sent_at IS NULL${ORDER}`).all()
    : d.prepare<WakeupRow, [string]>(`SELECT ${COLUMNS} FROM wakeups WHERE sent_at IS NULL AND session_id = ?${ORDER}`).all(sessionId);
  return rows.map(toWakeup);
}

/** The session's pending wake-ups, soonest first, as the session list and the wake-ups route carry them. */
export function listSessionWakeups(sessionId: string): SessionWakeup[] {
  return listPendingWakeups(sessionId).map(toSessionWakeup);
}

/** The pending wake-ups of each of `sessionIds`, soonest first; a session without any has no entry. */
export function pendingWakeupsBySession(sessionIds: Iterable<string>): Map<string, SessionWakeup[]> {
  const wanted = new Set(sessionIds);
  const bySession = new Map<string, SessionWakeup[]>();
  for (const wakeup of listPendingWakeups()) {
    if (!wanted.has(wakeup.sessionId)) continue;
    const list = bySession.get(wakeup.sessionId);
    if (list) list.push(toSessionWakeup(wakeup));
    else bySession.set(wakeup.sessionId, [toSessionWakeup(wakeup)]);
  }
  return bySession;
}

/** Epoch ms of the next pending wake-up that is not due yet (one the user triggered early is due now), or null when none is. */
export function nextFutureDueAt(now: number): number | null {
  const row = existingDb()?.prepare<{ next: number | null }, [number]>("SELECT MIN(due_at) AS next FROM wakeups WHERE sent_at IS NULL AND early = 0 AND due_at > ?").get(now);
  return row?.next ?? null;
}

/** Prunes sent rows past their keep time and marks a claim too old to send again as sent. Run on every tick. */
export function sweepWakeups(now: number): void {
  const d = existingDb();
  if (!d) return;
  d.prepare("DELETE FROM wakeups WHERE sent_at IS NOT NULL AND sent_at < ?").run(now - KEEP_SENT_MS);
  d.prepare("UPDATE wakeups SET sent_at = ?, claimed_at = NULL, claim_id = NULL WHERE sent_at IS NULL AND claimed_at IS NOT NULL AND claimed_at < ?").run(now, now - STALE_CLAIM_MS);
}

/**
 * A claim nobody holds: none, older than CLAIM_MS, or made by a clock that has since been set back by more than
 * CLAIM_MS. A server whose clock reads a little ahead of ours still holds its live claim, so the cut is at
 * `now + CLAIM_MS`, not `now`. Bind `(now - CLAIM_MS, now + CLAIM_MS)`.
 */
const CLAIM_FREE = "(claimed_at IS NULL OR claimed_at < ? OR claimed_at > ?)";
/** What `CLAIM_FREE` binds, in its order. */
const claimFree: (now: number) => [number, number] = (now) => [now - CLAIM_MS, now + CLAIM_MS];

/** The pending rows to send now: due (or triggered early), and unclaimed or claimed by a server that stopped sending. */
export function dueWakeups(now: number): Wakeup[] {
  const d = existingDb();
  if (!d) return [];
  return d.prepare<WakeupRow, [number, number, number]>(`SELECT ${COLUMNS} FROM wakeups WHERE sent_at IS NULL AND (early = 1 OR due_at <= ?) AND ${CLAIM_FREE}${ORDER}`).all(now, ...claimFree(now)).map(toWakeup);
}

/** One server's hold on a row. The id is random: two servers claiming in the same millisecond never share a token. */
export interface Claim {
  at: number;
  id: string;
}

/** Takes the row for this server; null when another server holds a live claim. Only the holder's token acts on the claim. */
export function claimWakeup(id: string, now: number): Claim | null {
  const claim: Claim = { at: now, id: randomUUID() };
  return db().prepare(`UPDATE wakeups SET claimed_at = ?, claim_id = ? WHERE id = ? AND sent_at IS NULL AND ${CLAIM_FREE}`).run(claim.at, claim.id, id, ...claimFree(now)).changes === 1 ? claim : null;
}

/** Not sent this time: the row is due again on a later tick and can be cancelled meanwhile. A stale token (the claim expired and another server took the row) changes nothing. */
export function releaseWakeup(id: string, claim: Claim): void {
  db().prepare("UPDATE wakeups SET claimed_at = NULL, claim_id = NULL WHERE id = ? AND sent_at IS NULL AND claimed_at = ? AND claim_id = ?").run(id, claim.at, claim.id);
}

/** The claim is held a further CLAIM_MS from `now`, right before a send; null when the token no longer holds the row (cancelled, sent, or taken over). */
export function renewWakeup(id: string, claim: Claim, now: number): Claim | null {
  const renewed: Claim = { at: now, id: randomUUID() };
  return db().prepare("UPDATE wakeups SET claimed_at = ?, claim_id = ? WHERE id = ? AND sent_at IS NULL AND claimed_at = ? AND claim_id = ?").run(renewed.at, renewed.id, id, claim.at, claim.id).changes === 1 ? renewed : null;
}

export function markWakeupSent(id: string, now: number): boolean {
  const sent = db().prepare("UPDATE wakeups SET sent_at = ?, claimed_at = NULL, claim_id = NULL WHERE id = ? AND sent_at IS NULL").run(now, id).changes === 1;
  if (sent) changed();
  return sent;
}

/** `sending` while a server holds a live claim on the row. */
export function cancelWakeup(sessionId: string, id: string, now: number): "cancelled" | "sending" | "not_found" {
  const d = existingDb();
  if (!d) return "not_found";
  if (d.prepare(`DELETE FROM wakeups WHERE session_id = ? AND id = ? AND sent_at IS NULL AND ${CLAIM_FREE}`).run(sessionId, id, ...claimFree(now)).changes > 0) {
    changed();
    return "cancelled";
  }
  return d.prepare("SELECT 1 FROM wakeups WHERE session_id = ? AND id = ? AND sent_at IS NULL").get(sessionId, id) ? "sending" : "not_found";
}

/** The user pressed "Wake now": the row is due at once and keeps its planned time. `sending` while a server holds a live claim. */
export function triggerWakeupNow(sessionId: string, id: string, now: number): "triggered" | "sending" | "not_found" {
  const d = existingDb();
  if (!d) return "not_found";
  if (d.prepare(`UPDATE wakeups SET early = 1 WHERE session_id = ? AND id = ? AND sent_at IS NULL AND ${CLAIM_FREE}`).run(sessionId, id, ...claimFree(now)).changes > 0) {
    changed();
    return "triggered";
  }
  return d.prepare("SELECT 1 FROM wakeups WHERE session_id = ? AND id = ? AND sent_at IS NULL").get(sessionId, id) ? "sending" : "not_found";
}

/** The session is gone or archived: nothing wakes it again. */
export function removeSessionWakeups(sessionId: string): void {
  const d = existingDb();
  if (!d) return;
  if (d.prepare("DELETE FROM wakeups WHERE session_id = ?").run(sessionId).changes > 0) changed();
}

/**
 * A session move: the old id's wake-ups follow. A request the new id already has a row for keeps that row
 * (both rows are the same call, and the new one may already be sent), so the unique key never aborts the move.
 */
export function renameSessionWakeups(from: string, to: string): void {
  if (from === to) return;
  const d = existingDb();
  if (!d) return;
  let moved = false;
  transaction(d, () => {
    d.prepare("DELETE FROM wakeups WHERE session_id = ? AND request_id IS NOT NULL AND request_id IN (SELECT request_id FROM wakeups WHERE session_id = ? AND request_id IS NOT NULL)").run(from, to);
    moved = d.prepare("UPDATE wakeups SET session_id = ? WHERE session_id = ?").run(to, from).changes > 0;
  });
  if (moved) changed();
}

/** The store's connection and `PRAGMA data_version`, which moves only when another connection wrote: a runner
 * compares it to see another server's changes. Undefined without a store. */
export function storeVersion(): { db: Database; version: number } | undefined {
  const d = existingDb();
  if (!d) return undefined;
  return { db: d, version: d.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? 0 };
}
