import { isRecord } from "./type-guards";
import { isValidSubagentId } from "./subagent-types";

export interface InitialNavigation {
  requestedCwd: string | null;
  sessionId: string | null;
  hostId?: string;
  subagentId?: string;
}

export function getInitialNavigation(searchParams: Pick<URLSearchParams, "get">): InitialNavigation {
  const requestedCwd = searchParams.get("cwd")?.trim() || null;
  const hostId = searchParams.get(requestedCwd ? "hostId" : "host");
  const sessionId = requestedCwd ? null : searchParams.get("session");
  const child = sessionId && searchParams.get("subagent");

  return {
    requestedCwd,
    sessionId,
    ...(child && isValidSubagentId(child) ? { subagentId: child } : {}),
    ...(hostId !== null ? { hostId } : {}),
  };
}

export function initialSessionMatches(
  session: { id: string; hostId?: string },
  navigation: Pick<InitialNavigation, "sessionId" | "hostId">,
): boolean {
  return session.id === navigation.sessionId
    && (navigation.hostId === undefined || (session.hostId ?? "local") === navigation.hostId);
}

type SessionTarget = { id: string; hostId?: string };

export function sameSessionTarget(left: SessionTarget, right: SessionTarget): boolean {
  return left.id === right.id && (left.hostId ?? "local") === (right.hostId ?? "local");
}

export function sessionNavigationUrl(session: SessionTarget, subagentId?: string): string {
  const url = `?session=${encodeURIComponent(session.id)}&host=${encodeURIComponent(session.hostId ?? "local")}`;
  return subagentId ? `${url}&subagent=${encodeURIComponent(subagentId)}` : url;
}

export function findSessionTarget<T extends SessionTarget>(
  sessions: readonly T[],
  target: SessionTarget,
): T | undefined {
  return sessions.find((session) => sameSessionTarget(session, target));
}

/** localStorage key of the session the installed app last showed. */
export const LAST_OPENED_SESSION_KEY = "ompweb.lastOpenedSession";

function readLastOpenedSession(storage: Pick<Storage, "getItem">): SessionTarget | null {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(LAST_OPENED_SESSION_KEY) ?? "null");
    if (!isRecord(parsed) || typeof parsed.id !== "string" || parsed.id === "") return null;
    return { id: parsed.id, hostId: typeof parsed.hostId === "string" && parsed.hostId !== "" ? parsed.hostId : undefined };
  } catch {
    return null;
  }
}

/** The installed app is the only one that reopens its last session, so only it remembers one: a browser tab's visits must not choose where the app starts. */
export function rememberLastOpenedSession(
  session: SessionTarget,
  win: Pick<LastOpenedRestoreEnv, "matchMedia"> & { localStorage: Pick<Storage, "setItem"> } = window,
): void {
  try {
    if (!win.matchMedia("(display-mode: standalone)").matches) return;
    win.localStorage.setItem(LAST_OPENED_SESSION_KEY, JSON.stringify({ id: session.id, hostId: session.hostId ?? "local" }));
  } catch {
    // Storage refused: the next start simply opens no session.
  }
}

/** Drops the remembered session when it is `session` (it no longer exists); another session's entry stays. */
export function forgetLastOpenedSession(session: SessionTarget, storage: Pick<Storage, "getItem" | "removeItem"> = window.localStorage): void {
  try {
    const last = readLastOpenedSession(storage);
    if (last && sameSessionTarget(last, session)) storage.removeItem(LAST_OPENED_SESSION_KEY);
  } catch {
    // Nothing to forget without storage.
  }
}

export interface LastOpenedRestoreEnv {
  location: Pick<Location, "search" | "pathname" | "hash">;
  history: Pick<History, "state" | "replaceState">;
  localStorage: Pick<Storage, "getItem">;
  matchMedia: (query: string) => { matches: boolean };
}

/**
 * An installed app opened without a session in its address reopens the one it
 * last showed, by putting the same `?session=&host=` a session link carries
 * into the URL before the app reads it; the usual restore does the rest. A
 * browser tab, a link that names a session, and a new-chat launch (`cwd`) are
 * left alone. Returns whether the address changed.
 */
export function restoreLastOpenedSession(win: LastOpenedRestoreEnv = window): boolean {
  try {
    if (!win.matchMedia("(display-mode: standalone)").matches) return false;
    const params = new URLSearchParams(win.location.search);
    if (params.has("session") || params.has("cwd")) return false;
    const last = readLastOpenedSession(win.localStorage);
    if (!last) return false;
    params.set("session", last.id);
    params.set("host", last.hostId ?? "local");
    win.history.replaceState(win.history.state, "", `${win.location.pathname}?${params}${win.location.hash}`);
    return true;
  } catch {
    return false;
  }
}
