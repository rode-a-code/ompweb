import {
  NO_NOTIFICATION_LEVELS,
  effectiveLevel,
  parseNotificationLevels,
  withNotificationLevel,
  withWorkspaceNotificationLevel,
  type NotificationLevel,
  type NotificationLevels,
} from "./notification-levels";
import { readSessionList } from "./session-list-store";
import { workspaceMarkKeys, type MarkedPlace } from "./workspace-mark";

/**
 * The notification levels as this browser shows them, shared by the sidebar,
 * the completion sound and the agent's notify tool: what the server holds, as
 * far as known, with the changes still on their way applied on top. A refused
 * or lost change just drops out, so what shows is never a mix of undone steps.
 */

type Change = (data: NotificationLevels) => NotificationLevels;

/** A request still unanswered after this long counts as failed, so it cannot hold back later ones. */
const REQUEST_TIMEOUT_MS = 15_000;

/** What the server holds, from its last answer and the changes it accepted. */
let confirmed: NotificationLevels = NO_NOTIFICATION_LEVELS;
/** Sent or waiting to be sent, oldest first. */
const unconfirmed: Change[] = [];
let current: NotificationLevels = NO_NOTIFICATION_LEVELS;
/** Counts local changes (start and end), so a server answer read across one is told apart. */
let revision = 0;
let writes: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();

export function readNotificationLevels(): NotificationLevels {
  return current;
}

export function subscribeNotificationLevels(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function sameLevelMap(a: Readonly<Record<string, NotificationLevel>>, b: Readonly<Record<string, NotificationLevel>>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/** Show `confirmed` with the unconfirmed changes. Unchanged parts keep their
 *  identity, so only rows whose level changed re-render. */
function show(): void {
  const next = unconfirmed.reduce((data, change) => change(data), confirmed);
  const sessions = sameLevelMap(current.sessions, next.sessions) ? current.sessions : next.sessions;
  const workspaces = sameLevelMap(current.workspaces, next.workspaces) ? current.workspaces : next.workspaces;
  if (sessions === current.sessions && workspaces === current.workspaces) return;
  current = { sessions, workspaces };
  for (const listener of listeners) listener();
}

/** Take this before asking the server; pass it to `publishServerNotificationLevels`. */
export function notificationLevelsRevision(): number {
  return revision;
}

/** Take the server's answer. Refused (false) when a change made here was under
 *  way or landed since `startedAt`: the answer may predate it. */
export function publishServerNotificationLevels(next: NotificationLevels, startedAt: number): boolean {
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

async function readAnswer(response: Response): Promise<NotificationLevels> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid notification levels");
  return parseNotificationLevels(JSON.stringify(body));
}

/** Show `change` at once and send it after the earlier ones. `accepted` reads
 *  what the server holds now from its answer. False when the change failed. */
function write(body: unknown, change: Change, accepted: (response: Response) => Promise<NotificationLevels> | NotificationLevels): Promise<boolean> {
  revision += 1;
  unconfirmed.push(change);
  show();
  const result = writes.then(async () => {
    try {
      confirmed = await request("/api/notification-levels", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, accepted);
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

/** Set one session's level, or clear it (null). False when the server refused. */
export function setSessionNotificationLevel(sessionId: string, level: NotificationLevel | null): Promise<boolean> {
  return write({ sessionId, level }, (data) => withNotificationLevel(data, sessionId, level), readAnswer);
}

/** Set one workspace's level (`workspaces` holds every key of the workspace),
 *  or clear it (null). False when the server refused. */
export function setWorkspaceNotificationLevel(workspaces: readonly string[], level: NotificationLevel | null): Promise<boolean> {
  const keys = [...workspaces];
  return write({ workspaces: keys, level }, (data) => withWorkspaceNotificationLevel(data, keys, level), readAnswer);
}

/** The level in effect for a session: its own mark, else its workspace's
 *  (from the last list answer, else `fallbackPlace`), else null (default). */
export function notificationLevelForSession(sessionId: string | null | undefined, fallbackPlace?: MarkedPlace | null): NotificationLevel | null {
  const listed = sessionId ? readSessionList().sessions.find((session) => session.id === sessionId) : undefined;
  const keys = workspaceMarkKeys(listed ?? fallbackPlace ?? {});
  return effectiveLevel(readNotificationLevels(), sessionId ? [sessionId] : [], keys);
}

export function resetNotificationLevelStoreForTests(): void {
  confirmed = current = NO_NOTIFICATION_LEVELS;
  unconfirmed.length = 0;
  revision = 0;
  writes = Promise.resolve();
}
