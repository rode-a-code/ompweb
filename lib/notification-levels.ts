// ============================================================================
// Notification levels — pure helpers shared by the server registry
// (lib/notification-level-registry.ts), the notification hub and the browser.
//
// A level is a mark on a session or a workspace that narrows (or widens) what
// a device is notified about. A session's own level wins over its workspace's,
// and a set level over the device's own types; a device with notifications off
// stays silent.
// ============================================================================

import type { NotificationType } from "./notification-events";

export const NOTIFICATION_LEVELS = ["all", "attention", "off"] as const;
export type NotificationLevel = (typeof NOTIFICATION_LEVELS)[number];

export interface NotificationLevels {
  /** Level by session id. A session without one is absent. */
  sessions: Readonly<Record<string, NotificationLevel>>;
  /** Level by workspace key (lib/workspace-mark.ts: the grouped key first, and
   *  any other key of the same workspace when it joined a pool later). */
  workspaces: Readonly<Record<string, NotificationLevel>>;
}

export const NO_NOTIFICATION_LEVELS: NotificationLevels = { sessions: {}, workspaces: {} };

const LEVELS: ReadonlySet<string> = new Set(NOTIFICATION_LEVELS);

export function parseNotificationLevel(value: unknown): NotificationLevel | null {
  return typeof value === "string" && LEVELS.has(value) ? value as NotificationLevel : null;
}

function parseLevelMap(value: unknown): Record<string, NotificationLevel> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const levels: Record<string, NotificationLevel> = {};
  for (const [key, raw] of Object.entries(value)) {
    const level = parseNotificationLevel(raw);
    if (key.trim() !== "" && level) levels[key] = level;
  }
  return levels;
}

/** Parse the levels file. Invalid entries are dropped; input without a level
 *  map (corrupt or foreign) yields no levels. */
export function parseNotificationLevels(raw: string): NotificationLevels {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as { sessions?: unknown; workspaces?: unknown } : {};
  return { sessions: parseLevelMap(body.sessions), workspaces: parseLevelMap(body.workspaces) };
}

/** The first set level among the session's ids (its current id and the ids omp
 *  moved it from), then among its workspace keys. Null when none is set. */
export function effectiveLevel(
  levels: NotificationLevels,
  sessionIds: readonly string[],
  workspaceKeys: string | readonly string[] | null | undefined,
): NotificationLevel | null {
  for (const id of sessionIds) {
    if (id && Object.hasOwn(levels.sessions, id)) return levels.sessions[id];
  }
  const keys = typeof workspaceKeys === "string" ? [workspaceKeys] : workspaceKeys ?? [];
  for (const key of keys) {
    if (key && Object.hasOwn(levels.workspaces, key)) return levels.workspaces[key];
  }
  return null;
}

/**
 * Whether a device with notifications enabled gets `type` at `level`. A level
 * replaces the device's own types: `all` lets everything through, `attention`
 * questions and errors, `off` nothing; `test`, `resetUsed` and `job` ignore
 * levels. A device with `enabled: false` is filtered out before this.
 */
export function levelAllows(
  level: NotificationLevel | null | undefined,
  type: NotificationType | "test",
  deviceTypes: Readonly<Partial<Record<NotificationType, boolean>>>,
): boolean {
  if (type === "test") return true;
  if (type === "resetUsed" || type === "job") return deviceTypes[type] === true;
  switch (level) {
    case "all":
      return true;
    case "attention":
      return type === "input" || type === "error";
    case "off":
      return false;
    default:
      return deviceTypes[type] === true;
  }
}

/** Whether the level itself drops this type: the event stays in the bell list,
 *  already read, and is not counted as new. `job` and `resetUsed` ignore levels. */
export function levelSilences(level: NotificationLevel | null | undefined, type: NotificationType | "test"): boolean {
  if (!level || type === "test" || type === "resetUsed" || type === "job") return false;
  return level === "off" || (level === "attention" && type !== "input" && type !== "error");
}

/** Set one session's level, or clear it (null). Returns the same object when
 *  nothing changes, so callers can skip a write. */
export function withNotificationLevel(
  data: NotificationLevels,
  sessionId: string,
  level: NotificationLevel | null,
): NotificationLevels {
  if (level === null) return withNotificationLevelsForgotten(data, [sessionId]);
  if (!sessionId || (Object.hasOwn(data.sessions, sessionId) && data.sessions[sessionId] === level)) return data;
  return { ...data, sessions: { ...data.sessions, [sessionId]: level } };
}

/** Set one workspace's level, or clear it (null). `workspaces` holds every key
 *  of the workspace (`workspaceMarkKeys`): set stores under the first key and
 *  clears the others, null clears all. */
export function withWorkspaceNotificationLevel(
  data: NotificationLevels,
  workspaces: readonly string[],
  level: NotificationLevel | null,
): NotificationLevels {
  const keys = [...new Set(workspaces.filter((key) => key !== ""))];
  if (keys.length === 0) return data;
  if (level === null) {
    const present = keys.filter((key) => Object.hasOwn(data.workspaces, key));
    if (present.length === 0) return data;
    const next = { ...data.workspaces };
    for (const key of present) delete next[key];
    return { ...data, workspaces: next };
  }
  const [first, ...rest] = keys;
  if (Object.hasOwn(data.workspaces, first) && data.workspaces[first] === level && rest.every((key) => !Object.hasOwn(data.workspaces, key))) return data;
  const next: Record<string, NotificationLevel> = { ...data.workspaces, [first]: level };
  for (const key of rest) delete next[key];
  return { ...data, workspaces: next };
}

/** Drop the levels of sessions that are gone. */
export function withNotificationLevelsForgotten(data: NotificationLevels, ids: Iterable<string>): NotificationLevels {
  const gone = [...ids].filter((id) => Object.hasOwn(data.sessions, id));
  if (gone.length === 0) return data;
  const sessions = { ...data.sessions };
  for (const id of gone) delete sessions[id];
  return { ...data, sessions };
}

/** A conversation omp moved to a new session id keeps its level; one the new
 *  id already has wins. Returns the same object when nothing changes. */
export function withNotificationLevelMoved(data: NotificationLevels, from: string, to: string): NotificationLevels {
  if (from === to || !Object.hasOwn(data.sessions, from)) return data;
  const { [from]: moved, ...sessions } = data.sessions;
  return { ...data, sessions: Object.hasOwn(sessions, to) ? sessions : { ...sessions, [to]: moved } };
}
