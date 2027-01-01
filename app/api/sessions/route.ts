import { createHash } from "crypto";
import { apiErrorResponse, ifNoneMatchSatisfied } from "@/lib/api-utils";
import { createServerTiming, withServerTiming } from "@/lib/load-timing";
import { HostOpError } from "@/lib/hosts/link-protocol";
import { assertLocalListKnown, listSessionsAllHosts } from "@/lib/hosts/session-index";
import { loadNotificationLevels } from "@/lib/notification-level-registry";
import { getRunningRpcSessions } from "@/lib/rpc-manager";
import { loadSessionCategories } from "@/lib/session-category-registry";
import { lockMarks } from "@/lib/session-lock";
import { lockSummaryFor, lockViewFor } from "@/lib/session-lock-view";
import { requestOwner } from "@/lib/web-auth";
import type { MarkedPlace } from "@/lib/workspace-mark";
import { loadSessionPins } from "@/lib/session-pin-registry";
import { loadSessionWorkerMarks } from "@/lib/session-worker-registry";
import type { SessionInfo, SessionWakeup } from "@/lib/types";
import { pendingWakeupsBySession } from "@/lib/wakeups/store";
import { readAgentToolsEnabledFromDisk } from "@/lib/web-settings";

// The session list mixes on-disk sessions with the live runningSessionIds set,
// which changes on every agent turn, so it must never be cached by proxies or
// the browser. An ETag is still computed so conditional GETs short-circuit to
// a 304 when nothing changed (cheap client-side polling, server-side response
// body skipped).
const SESSION_LIST_HEADERS = {
  "Cache-Control": "no-store",
  Vary: "Cookie",
} as const;

let wakeupsWarned = false;

/** The listed sessions' pending wake-ups, and whether Agent tools is off (then nothing is sent). An unreadable store
 * leaves both out and is logged once: the session list must not fail for it. */
function sessionWakeups(sessionIds: string[]): { bySession: Map<string, SessionWakeup[]>; paused: boolean } {
  try {
    const bySession = pendingWakeupsBySession(sessionIds);
    wakeupsWarned = false;
    return { bySession, paused: bySession.size > 0 && !readAgentToolsEnabledFromDisk() };
  } catch (error) {
    if (!wakeupsWarned) {
      wakeupsWarned = true;
      console.warn(`[omp-web] wake-ups could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { bySession: new Map(), paused: false };
  }
}

/** The list's rows are cached objects other readers share: a row with wake-ups is a copy. */
function withWakeups(session: SessionInfo, bySession: Map<string, SessionWakeup[]>): SessionInfo {
  const wakeups = bySession.get(session.id);
  return wakeups ? { ...session, wakeups } : session;
}

export async function GET(req: Request) {
  const timing = createServerTiming();
  try {
    const filterId = new URL(req.url).searchParams.get("id");

    const sessions = await timing.timeAsync("host-list", () => listSessionsAllHosts());
    if (sessions.length === 0) assertLocalListKnown();
    const owner = requestOwner(req);
    const view = lockViewFor(owner);
    const lock = lockSummaryFor(owner);
    const hiddenSession = (s: { id: string } & MarkedPlace): boolean => view !== null && (view.session(s.id) || view.place(s));
    const runningSessions = timing.time("running", () => getRunningRpcSessions())
      .filter((s) => !hiddenSession(s));
    const runningSessionIds = runningSessions.map((s) => s.id);

    if (filterId) {
      const matched = sessions.filter((s) => s.id === filterId && !hiddenSession(s));
      const { bySession, paused } = sessionWakeups(matched.map((s) => s.id));
      const body = {
        sessions: matched.map((s) => withWakeups(s, bySession)),
        runningSessionIds,
        runningSessions,
        lock,
        ...(paused ? { wakeupsPaused: true as const } : {}),
      };
      const bodyJson = timing.time("serialise", () => JSON.stringify(body));
      return withServerTiming(new Response(bodyJson, {
        headers: { "Content-Type": "application/json", ...SESSION_LIST_HEADERS },
      }), timing);
    }

    const visibleSessions = view ? sessions.filter((s) => !hiddenSession(s)) : sessions;
    // Pins, worker marks, categories and notification levels are read fresh (a
    // tiny file each) so one made on another device shows on the next poll.
    // Those of a session that is gone (deleted or archived elsewhere) are left
    // out: live sessions not yet flushed to disk keep theirs.
    const listedIds = new Set([...visibleSessions.map((s) => s.id), ...runningSessionIds]);
    const [pinnedSessionIds, workerMarks, categories, notificationLevels] = timing.time("pins", () => [
      loadSessionPins().filter((id) => listedIds.has(id)),
      loadSessionWorkerMarks(),
      loadSessionCategories(),
      loadNotificationLevels(),
    ] as const);
    const { bySession: wakeups, paused: wakeupsPaused } = sessionWakeups(visibleSessions.map((s) => s.id));
    const protectedWorkspaceKeys = view ? lockMarks().workspaces : null;
    const body = {
      sessions: visibleSessions.map((s) => withWakeups(s, wakeups)),
      runningSessionIds,
      runningSessions,
      pinnedSessionIds,
      workerSessionIds: workerMarks.workers.filter((id) => listedIds.has(id)),
      notWorkerSessionIds: workerMarks.notWorkers.filter((id) => listedIds.has(id)),
      categories: categories.categories,
      sessionCategories: Object.fromEntries(Object.entries(categories.sessions).filter(([id]) => listedIds.has(id))),
      notificationLevels: {
        sessions: Object.fromEntries(Object.entries(notificationLevels.sessions).filter(([id]) => listedIds.has(id))),
        workspaces: protectedWorkspaceKeys
          ? Object.fromEntries(Object.entries(notificationLevels.workspaces).filter(([key]) => !protectedWorkspaceKeys.has(key)))
          : notificationLevels.workspaces,
      },
      lock,
      ...(wakeupsPaused ? { wakeupsPaused: true as const } : {}),
    };
    // Gzip and identity carry the same JSON but not the same bytes.
    const { bodyJson, etag } = timing.time("serialise", () => {
      const json = JSON.stringify(body);
      return { bodyJson: json, etag: `W/"${createHash("sha1").update(json).digest("hex").slice(0, 16)}"` };
    });
    const headers = { ...SESSION_LIST_HEADERS, ETag: etag, Vary: "Cookie, Accept-Encoding" };
    if (ifNoneMatchSatisfied(req.headers.get("if-none-match"), etag)) {
      return withServerTiming(new Response(null, { status: 304, headers }), timing);
    }
    return withServerTiming(new Response(bodyJson, { headers: { ...headers, "Content-Type": "application/json" } }), timing);
  } catch (error) {
    if (error instanceof HostOpError) return apiErrorResponse(error);
    return Response.json(
      { error: error instanceof Error ? error.message : String(error), code: "internal_error" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
