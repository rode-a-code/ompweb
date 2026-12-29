import { DatabaseSync } from "node:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { resolve } from "path";
import { getAgentDir } from "./omp/paths";
import {
  DEFAULT_SESSION_CATEGORIES,
  parseCategoryAssignments,
  parseCategoryList,
  parseSessionCategories,
  withCategoryChange,
  withSessionCategoriesForgotten,
  withSessionCategory,
  withSessionCategoryMoved,
  type CategoryChange,
  type SessionCategories,
} from "./session-categories";

// Session categories on disk: ~/.omp/agent/omp-web/session-categories.json
// (the list and every session's category), shared by every browser and device,
// written like the pin file beside it (lib/session-pin-registry.ts). The
// category of a session omp no longer lists stays until it is deleted or
// archived. Every update is one locked read-modify-write (a sqlite lock file),
// so two servers never drop each other's change; a file this version cannot
// read in full (damaged, or another version's) aborts the update instead of
// being overwritten, and unknown fields are written back.

function categoriesPath(): string {
  return resolve(getAgentDir(), "omp-web", "session-categories.json");
}

function categoriesLockPath(): string {
  return resolve(getAgentDir(), "omp-web", "session-categories.lock.sqlite");
}

/** A request named a category that is not in the list (deleted on another device). */
export class UnknownSessionCategoryError extends Error {
  readonly code = "unknown_session_category";
  constructor() {
    super("This category no longer exists");
  }
}

/** An added category does not fit. */
export class SessionCategoriesFullError extends Error {
  readonly code = "session_categories_full";
  constructor() {
    super("No room for another category");
  }
}

/** The categories and assignments; a missing or unreadable file yields the defaults. */
export function loadSessionCategories(): SessionCategories {
  const path = categoriesPath();
  if (existsSync(path)) {
    try {
      return parseSessionCategories(readFileSync(path, "utf8"));
    } catch {
      // Fall through to the defaults.
    }
  }
  return { categories: DEFAULT_SESSION_CATEGORIES, sessions: {} };
}

/** The file for an update: a missing one holds the defaults; one that cannot be
 *  read in full throws, so the caller never saves over what it could not read.
 *  `file` is the parsed content, for the fields to write back. */
function readSessionCategoriesForUpdate(): { data: SessionCategories; file: object | null } {
  let raw: string;
  try {
    raw = readFileSync(categoriesPath(), "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return { data: { categories: DEFAULT_SESSION_CATEGORIES, sessions: {} }, file: null };
    throw error;
  }
  let file: unknown;
  try {
    file = JSON.parse(raw);
  } catch (error) {
    throw new Error(`The session categories file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { categories, sessions = {} } = (file ?? {}) as { categories?: unknown; sessions?: unknown };
  const list = parseCategoryList(categories);
  if (!list || !sessions || typeof sessions !== "object" || Array.isArray(sessions) || Object.values(sessions).some((id) => typeof id !== "string")) {
    throw new Error("The session categories file holds entries this version cannot read; it is left as it is");
  }
  return { data: { categories: list, sessions: parseCategoryAssignments(sessions, list) }, file: file as object };
}

function saveSessionCategories(data: SessionCategories, file: object | null): void {
  const path = categoriesPath();
  mkdirSync(resolve(path, ".."), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(temp, `${JSON.stringify({ version: 1, ...file, categories: data.categories, sessions: data.sessions }, null, 2)}\n`, "utf8");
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
function updateSessionCategories(change: (current: SessionCategories) => SessionCategories): SessionCategories {
  mkdirSync(resolve(getAgentDir(), "omp-web"), { recursive: true });
  const lockPath = categoriesLockPath();
  closeSync(openSync(lockPath, "a", 0o600));
  chmodSync(lockPath, 0o600);
  const lock = new DatabaseSync(lockPath);
  try {
    lock.exec("PRAGMA busy_timeout = 5000");
    lock.exec("BEGIN IMMEDIATE");
    const { data: current, file } = readSessionCategoriesForUpdate();
    const next = change(current);
    if (next !== current) saveSessionCategories(next, file);
    lock.exec("COMMIT");
    return next;
  } catch (error) {
    if (lock.isTransaction) lock.exec("ROLLBACK");
    throw error;
  } finally {
    lock.close();
  }
}

/** Give one session a category, or clear it (null). Throws
 *  `UnknownSessionCategoryError` for a category that is not in the list. */
export function setSessionCategory(id: string, categoryId: string | null): void {
  updateSessionCategories((current) => {
    if (categoryId !== null && !current.categories.some((category) => category.id === categoryId)) throw new UnknownSessionCategoryError();
    return withSessionCategory(current, id, categoryId);
  });
}

/** Apply one edit of the list (validated by the caller) to the stored one;
 *  a deleted category is cleared from its sessions. Returns what was saved. */
export function changeSessionCategoryList(change: CategoryChange): SessionCategories {
  return updateSessionCategories((current) => {
    const next = withCategoryChange(current, change);
    if (!next) throw change.op === "add" ? new SessionCategoriesFullError() : new UnknownSessionCategoryError();
    return next;
  });
}

/** Drop the categories of sessions that were deleted or archived. Best effort: a
 *  file failure must never fail the deletion that triggered it. */
export function forgetSessionCategories(ids: Iterable<string>): void {
  try {
    updateSessionCategories((current) => withSessionCategoriesForgotten(current, ids));
  } catch {
    // A stale entry is harmless: the list only reports those of listed sessions.
  }
}

/** Keep a category on its conversation when omp moves it to a new session id
 *  (rpc-manager `onSessionMove`, registered in instrumentation.node.ts). Best
 *  effort, like `moveSessionPin`: it runs inside rpc-manager's move listeners. */
export function moveSessionCategory(from: string, to: string): void {
  try {
    updateSessionCategories((current) => withSessionCategoryMoved(current, from, to));
  } catch (error) {
    console.warn(`[omp-web] the category of ${from} did not follow its move to ${to}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
