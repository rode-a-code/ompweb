import { createHash } from "crypto";
import { apiErrorResponse, ifNoneMatchSatisfied } from "@/lib/api-utils";
import { createServerTiming, withServerTiming } from "@/lib/load-timing";
import { HostOpError } from "@/lib/hosts/link-protocol";
import { assertLocalListKnown, listSessionsAllHosts } from "@/lib/hosts/session-index";
import { getRunningRpcSessions } from "@/lib/rpc-manager";
import { loadSessionCategories } from "@/lib/session-category-registry";
import { loadSessionPins } from "@/lib/session-pin-registry";
import { loadSessionWorkerMarks } from "@/lib/session-worker-registry";

// The session list mixes on-disk sessions with the live runningSessionIds set,
// which changes on every agent turn, so it must never be cached by proxies or
// the browser. An ETag is still computed so conditional GETs short-circuit to
// a 304 when nothing changed (cheap client-side polling, server-side response
// body skipped).
const SESSION_LIST_HEADERS = {
  "Cache-Control": "no-store",
  Vary: "Cookie",
} as const;

export async function GET(req: Request) {
  const timing = createServerTiming();
  try {
    const filterId = new URL(req.url).searchParams.get("id");

    const sessions = await timing.timeAsync("host-list", () => listSessionsAllHosts());
    if (sessions.length === 0) assertLocalListKnown();
    const runningSessions = timing.time("running", () => getRunningRpcSessions());
    const runningSessionIds = runningSessions.map((s) => s.id);

    if (filterId) {
      const matched = sessions.filter((s) => s.id === filterId);
      const body = { sessions: matched, runningSessionIds, runningSessions };
      const bodyJson = timing.time("serialise", () => JSON.stringify(body));
      return withServerTiming(new Response(bodyJson, {
        headers: { "Content-Type": "application/json", ...SESSION_LIST_HEADERS },
      }), timing);
    }

    // Pins, worker marks and categories are read fresh (a tiny file each) so
    // one made on another device shows on the next poll. Those of a session
    // that is gone (deleted or archived elsewhere) are left out: live sessions
    // not yet flushed to disk keep theirs.
    const listedIds = new Set([...sessions.map((s) => s.id), ...runningSessionIds]);
    const [pinnedSessionIds, workerMarks, categories] = timing.time("pins", () => [
      loadSessionPins().filter((id) => listedIds.has(id)),
      loadSessionWorkerMarks(),
      loadSessionCategories(),
    ] as const);
    const body = {
      sessions,
      runningSessionIds,
      runningSessions,
      pinnedSessionIds,
      workerSessionIds: workerMarks.workers.filter((id) => listedIds.has(id)),
      notWorkerSessionIds: workerMarks.notWorkers.filter((id) => listedIds.has(id)),
      categories: categories.categories,
      sessionCategories: Object.fromEntries(Object.entries(categories.sessions).filter(([id]) => listedIds.has(id))),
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
