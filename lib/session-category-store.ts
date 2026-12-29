import {
  NO_SESSION_CATEGORIES,
  parseCategoryAssignments,
  parseCategoryList,
  withCategoryChange,
  withSessionCategory,
  type CategoryChange,
  type SessionCategories,
  type SessionCategory,
} from "./session-categories";

/**
 * The categories as this browser shows them, shared by the sidebar, the session
 * tabs and the settings editor: what the server holds, as far as known, with the
 * changes still on their way applied on top. A refused or lost change just drops
 * out, so what shows is never a mix of undone steps.
 */

type Change = (data: SessionCategories) => SessionCategories;

/** A request still unanswered after this long counts as failed, so it cannot hold back later ones. */
const REQUEST_TIMEOUT_MS = 15_000;

/** What the server holds, from its last answer and the changes it accepted. */
let confirmed: SessionCategories = NO_SESSION_CATEGORIES;
/** Sent or waiting to be sent, oldest first. */
const unconfirmed: Change[] = [];
let current: SessionCategories = NO_SESSION_CATEGORIES;
/** Counts local changes (start and end), so a server answer read across one is told apart. */
let revision = 0;
let writes: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();

export function readSessionCategories(): SessionCategories {
  return current;
}

export function subscribeSessionCategories(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Show `confirmed` with the unconfirmed changes. Unchanged parts keep their
 *  identity, so only rows whose category changed re-render. */
function show(): void {
  const next = unconfirmed.reduce((data, change) => change(data), confirmed);
  const categories = sameCategories(current.categories, next.categories) ? current.categories : next.categories;
  const sessions = sameAssignments(current.sessions, next.sessions) ? current.sessions : next.sessions;
  if (categories === current.categories && sessions === current.sessions) return;
  current = { categories, sessions };
  for (const listener of listeners) listener();
}

/** Take this before asking the server; pass it to `publishServerSessionCategories`. */
export function sessionCategoriesRevision(): number {
  return revision;
}

function sameCategories(a: readonly SessionCategory[], b: readonly SessionCategory[]): boolean {
  return a.length === b.length && a.every((category, index) => {
    const other = b[index];
    return category.id === other.id && category.name === other.name && category.letter === other.letter && category.color === other.color;
  });
}

function sameAssignments(a: SessionCategories["sessions"], b: SessionCategories["sessions"]): boolean {
  const ids = Object.keys(a);
  return ids.length === Object.keys(b).length && ids.every((id) => a[id] === b[id]);
}

/** Take the server's answer. Refused (false) when a change made here was under
 *  way or landed since `startedAt`: the answer may predate it. */
export function publishServerSessionCategories(next: SessionCategories, startedAt: number): boolean {
  if (unconfirmed.length > 0 || startedAt !== revision) return false;
  confirmed = next;
  show();
  return true;
}

/** Fetch and read one answer; an error status or a stalled request throws. */
async function request<T>(url: string, init: RequestInit, read: (response: Response) => Promise<T> | T): Promise<T> {
  // Not AbortSignal.timeout: older browsers lack it.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await read(response);
  } finally {
    clearTimeout(timer);
  }
}

async function readAnswer(response: Response): Promise<SessionCategories> {
  const body = await response.json() as { categories?: unknown; sessions?: unknown };
  const categories: readonly SessionCategory[] | null = parseCategoryList(body.categories);
  if (!categories) throw new Error("Invalid categories");
  return { categories, sessions: parseCategoryAssignments(body.sessions, categories) };
}

/** Read the categories from the server (and show them, unless a change made here overtook the read). */
export async function fetchSessionCategories(): Promise<SessionCategories> {
  const startedAt = revision;
  const data = await request("/api/session-categories", {}, readAnswer);
  publishServerSessionCategories(data, startedAt);
  return data;
}

/** Show `change` at once and send it after the earlier ones. `accepted` reads
 *  what the server holds now from its answer. False when the change failed. */
function write(url: string, body: unknown, change: Change, accepted: (response: Response) => Promise<SessionCategories> | SessionCategories): Promise<boolean> {
  revision += 1;
  unconfirmed.push(change);
  show();
  const result = writes.then(async () => {
    try {
      confirmed = await request(url, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, accepted);
      return true;
    } catch {
      return false;
    } finally {
      // Writes run one at a time, in order: this one is the oldest.
      unconfirmed.shift();
      revision += 1;
      show();
    }
  });
  writes = result;
  return result;
}

/** Give a session a category, or clear it (null). False when the server refused. */
export function assignSessionCategory(sessionId: string, categoryId: string | null): Promise<boolean> {
  const change: Change = (data) => withSessionCategory(data, sessionId, categoryId);
  return write(`/api/sessions/${encodeURIComponent(sessionId)}`, { category: categoryId }, change, () => change(confirmed));
}

/** Rename, reorder, recolor, add or delete a category. False when the server
 *  refused. The answer is the server's whole list, other devices' edits included. */
export function changeSessionCategories(change: CategoryChange): Promise<boolean> {
  return write("/api/session-categories", change, (data) => withCategoryChange(data, change) ?? data, readAnswer);
}

export function resetSessionCategoryStoreForTests(): void {
  confirmed = current = NO_SESSION_CATEGORIES;
  unconfirmed.length = 0;
  writes = Promise.resolve();
}
