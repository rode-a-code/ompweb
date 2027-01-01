import { DatabaseSync } from "node:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { resolve } from "path";
import { getAgentDir } from "./omp/paths";
import {
  parseNotificationLevels,
  withNotificationLevel,
  withNotificationLevelMoved,
  withNotificationLevelsForgotten,
  withWorkspaceNotificationLevel,
  type NotificationLevel,
  type NotificationLevels,
} from "./notification-levels";

// Notification levels on disk: ~/.omp/agent/omp-web/notification-levels.json
// (each session's and workspace's level), shared by every browser and device,
// written like the category file beside it (lib/session-category-registry.ts).
// Every update is one locked read-modify-write (a sqlite lock file), so two
// servers never drop each other's change; a file this version cannot read in
// full (damaged, or another version's) aborts the update instead of being
// overwritten, and unknown fields are written back.

function levelsPath(): string {
  return resolve(getAgentDir(), "omp-web", "notification-levels.json");
}

function levelsLockPath(): string {
  return resolve(getAgentDir(), "omp-web", "notification-levels.lock.sqlite");
}

/** The levels; a missing or unreadable file yields no levels. */
export function loadNotificationLevels(): NotificationLevels {
  const path = levelsPath();
  if (existsSync(path)) {
    try {
      return parseNotificationLevels(readFileSync(path, "utf8"));
    } catch {
      // Fall through to empty levels.
    }
  }
  return { sessions: {}, workspaces: {} };
}

/** The file for an update: a missing one holds no levels; one that cannot be
 *  read in full throws, so the caller never saves over what it could not read.
 *  `file` is the parsed content, for the fields to write back. */
function readNotificationLevelsForUpdate(): { data: NotificationLevels; file: object | null } {
  let raw: string;
  try {
    raw = readFileSync(levelsPath(), "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return { data: { sessions: {}, workspaces: {} }, file: null };
    throw error;
  }
  let file: unknown;
  try {
    file = JSON.parse(raw);
  } catch (error) {
    throw new Error(`The notification levels file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!file || typeof file !== "object" || Array.isArray(file)) {
    throw new Error("The notification levels file holds entries this version cannot read; it is left as it is");
  }
  const { sessions = {}, workspaces = {} } = file as { sessions?: unknown; workspaces?: unknown };
  for (const map of [sessions, workspaces]) {
    if (!map || typeof map !== "object" || Array.isArray(map) || Object.values(map).some((level) => typeof level !== "string")) {
      throw new Error("The notification levels file holds entries this version cannot read; it is left as it is");
    }
  }
  return { data: parseNotificationLevels(raw), file };
}

function saveNotificationLevels(data: NotificationLevels, file: object | null): void {
  const path = levelsPath();
  mkdirSync(resolve(path, ".."), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(temp, `${JSON.stringify({ version: 1, ...file, sessions: data.sessions, workspaces: data.workspaces }, null, 2)}\n`, "utf8");
    renameSync(temp, path);
  } finally {
    try {
      if (existsSync(temp)) rmSync(temp);
    } catch {
      // ignore cleanup failures
    }
  }
}

/** Run one read-modify-write under a cross-process lock (the category file's
 *  pattern), writing only when `change` returns a new object. */
function updateNotificationLevels(change: (current: NotificationLevels) => NotificationLevels): NotificationLevels {
  mkdirSync(resolve(getAgentDir(), "omp-web"), { recursive: true });
  const lockPath = levelsLockPath();
  closeSync(openSync(lockPath, "a", 0o600));
  chmodSync(lockPath, 0o600);
  const lock = new DatabaseSync(lockPath);
  try {
    lock.exec("PRAGMA busy_timeout = 5000");
    lock.exec("BEGIN IMMEDIATE");
    const { data: current, file } = readNotificationLevelsForUpdate();
    const next = change(current);
    if (next !== current) saveNotificationLevels(next, file);
    lock.exec("COMMIT");
    return next;
  } catch (error) {
    if (lock.isTransaction) lock.exec("ROLLBACK");
    throw error;
  } finally {
    lock.close();
  }
}

/** Give one session a level, or clear it (null). */
export function setSessionNotificationLevel(id: string, level: NotificationLevel | null): void {
  updateNotificationLevels((current) => withNotificationLevel(current, id, level));
}

/** Set a workspace's level under its first key (clearing the others), or clear
 *  all of its keys (null). */
export function setWorkspaceNotificationLevel(workspaces: readonly string[], level: NotificationLevel | null): void {
  updateNotificationLevels((current) => withWorkspaceNotificationLevel(current, workspaces, level));
}

/** Drop the levels of sessions that were deleted or archived. Best effort: a
 *  file failure must never fail the deletion that triggered it. */
export function forgetNotificationLevels(ids: Iterable<string>): void {
  try {
    updateNotificationLevels((current) => withNotificationLevelsForgotten(current, ids));
  } catch {
    // A stale entry is harmless: the list only reports those of listed sessions.
  }
}

/** Keep a level on its conversation when omp moves it to a new session id
 *  (rpc-manager `onSessionMove`, registered in instrumentation.node.ts). Best
 *  effort, like `moveSessionCategory`: it runs inside rpc-manager's move listeners. */
export function moveNotificationLevel(from: string, to: string): void {
  try {
    updateNotificationLevels((current) => withNotificationLevelMoved(current, from, to));
  } catch (error) {
    console.warn(`[omp-web] the notification level of ${from} did not follow its move to ${to}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
