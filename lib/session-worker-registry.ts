import { DatabaseSync } from "node:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { resolve } from "path";
import { getAgentDir } from "./omp/paths";
import { parseSessionWorkerMarks, withSessionWorkerMarked, withSessionWorkerMarksMoved, withSessionWorkersUnmarked, type SessionWorkerMark, type SessionWorkerMarks } from "./session-workers";

// Worker marks on disk: ~/.omp/agent/omp-web/session-workers.json, shared by
// every browser and device (and every omp-web instance on the agent dir),
// written like the pin file beside it (lib/session-pin-registry.ts). The mark
// of a session omp no longer lists stays until it is deleted or archived.
// Every update is one locked read-modify-write (a sqlite lock file, like
// lib/web-settings.ts), so two servers never drop each other's mark; an
// unreadable mark file aborts the update instead of being overwritten.

function marksPath(): string {
  return resolve(getAgentDir(), "omp-web", "session-workers.json");
}

function marksLockPath(): string {
  return resolve(getAgentDir(), "omp-web", "session-workers.lock.sqlite");
}

/** The marks; an unreadable file yields none. */
export function loadSessionWorkerMarks(): SessionWorkerMarks {
  const path = marksPath();
  if (!existsSync(path)) return { workers: [], notWorkers: [] };
  try {
    return parseSessionWorkerMarks(readFileSync(path, "utf8"));
  } catch {
    return { workers: [], notWorkers: [] };
  }
}

/** The marks for an update: a missing file is empty; any other read or parse
 *  failure throws so the caller never saves over marks it could not read. */
function readSessionWorkerMarksForUpdate(): SessionWorkerMarks {
  let raw: string;
  try {
    raw = readFileSync(marksPath(), "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return { workers: [], notWorkers: [] };
    throw error;
  }
  try {
    JSON.parse(raw);
  } catch (error) {
    throw new Error(`The worker marks file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseSessionWorkerMarks(raw);
}

function saveSessionWorkerMarks(marks: Readonly<SessionWorkerMarks>): void {
  const path = marksPath();
  mkdirSync(resolve(path, ".."), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(temp, `${JSON.stringify({ version: 1, workers: marks.workers, notWorkers: marks.notWorkers }, null, 2)}\n`, "utf8");
    renameSync(temp, path);
  } finally {
    try {
      if (existsSync(temp)) rmSync(temp);
    } catch {
      // ignore cleanup failures
    }
  }
}

/** Run one read-modify-write under a cross-process lock (the settings file's
 *  pattern), writing only when `change` returns a new object. */
function updateSessionWorkerMarks(change: (current: SessionWorkerMarks) => SessionWorkerMarks): void {
  mkdirSync(resolve(getAgentDir(), "omp-web"), { recursive: true });
  const lockPath = marksLockPath();
  closeSync(openSync(lockPath, "a", 0o600));
  chmodSync(lockPath, 0o600);
  const lock = new DatabaseSync(lockPath);
  try {
    lock.exec("PRAGMA busy_timeout = 5000");
    lock.exec("BEGIN IMMEDIATE");
    const current = readSessionWorkerMarksForUpdate();
    const next = change(current);
    if (next !== current) saveSessionWorkerMarks(next);
    lock.exec("COMMIT");
  } catch (error) {
    if (lock.isTransaction) lock.exec("ROLLBACK");
    throw error;
  } finally {
    lock.close();
  }
}

/** Mark one session as a worker, or as not one. The mark replaces the
 *  session's other mark; either way the session need not exist. */
export function setSessionWorkerMarked(id: string, mark: SessionWorkerMark): void {
  updateSessionWorkerMarks((current) => withSessionWorkerMarked(current, id, mark));
}

/** Drop the marks of sessions that were deleted or archived. Best effort: a
 *  mark file failure must never fail the deletion that triggered it. */
export function forgetSessionWorkerMarks(ids: Iterable<string>): void {
  try {
    updateSessionWorkerMarks((current) => withSessionWorkersUnmarked(current, ids));
  } catch {
    // A stale mark is harmless: the list only reports marks of listed sessions.
  }
}

/** Keep a mark on its conversation when omp moves it to a new session id
 *  (rpc-manager `onSessionMove`, registered in instrumentation.node.ts). Best
 *  effort, like `moveSessionPin`: it runs inside rpc-manager's move listeners. */
export function moveSessionWorkerMark(from: string, to: string): void {
  try {
    updateSessionWorkerMarks((current) => withSessionWorkerMarksMoved(current, from, to));
  } catch (error) {
    console.warn(`[omp-web] the worker mark of ${from} did not follow its move to ${to}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
