import { apiErrorResponse, hostOfflineResponse, opErrorResponse, resolveSessionHostOr404 } from "@/lib/api-utils";
import { HostOpError } from "@/lib/hosts/link-protocol";
import { createServerTiming, withServerTiming } from "@/lib/load-timing";
import { invalidateHostSessionList, listSessionsAllHosts } from "@/lib/hosts/session-index";
import type { SessionReadValue } from "@/lib/hosts/session-ops";
import { invalidateSessionCaches } from "@/lib/session-reader";
import { parseSavedParam } from "@/lib/saved-check";
import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { clearExitedRpcSession, getLiveRpcSessionIds, getRpcSession, getRunningRpcSessions, WebRpcError } from "@/lib/rpc-manager";
import { forgetSessionReplacementMappings, outboxScope, outboxSnapshot } from "@/lib/message-outbox";
import { removeSessionWatches } from "@/lib/github/watch-store";
import { removeSessionWakeups } from "@/lib/wakeups/store";
import { RpcCommandError, RpcCommandTimeoutError } from "@/lib/omp/rpc-process";
import { forgetNotificationLevels } from "@/lib/notification-level-registry";
import { forgetSessionCategories, setSessionCategory, UnknownSessionCategoryError } from "@/lib/session-category-registry";
import { forgetSessionProtection } from "@/lib/session-lock";
import { forgetSessionPins, placeSessionPin, SessionPinLimitError, setSessionPinned } from "@/lib/session-pin-registry";
import { forgetSessionWorkerMarks, setSessionWorkerMarked } from "@/lib/session-worker-registry";

/** Session-level failures a client retries instead of treating the request as
 *  applied: omp is busy, restarting or was reset, and the session keeps going.
 *  `session_slow` and `session_state_timeout` are the codes the wrapper and the
 *  `get_state` dispatch use for "the completion is unknown"; this route answers
 *  its own `RpcCommandTimeoutError` with `session_slow` below, and accepts the
 *  rest from any wrapper that raises them, so a client sees one stable name. */
const RETRIABLE_SESSION_CODES: Record<string, true> = {
  session_slow: true,
  session_state_timeout: true,
  session_restarting: true,
  session_unresponsive: true,
};

/** Stable, client-safe error body for catch-all handlers: details go to the
 *  server log only, never to the browser. */
function sessionsErrorResponse(error: unknown): Response {
  if (error instanceof WebRpcError && error.code === "session_busy") {
    return Response.json({ error: error.message, code: error.code }, { status: 409 });
  }
  // omp is busy, restarting or was reset — not gone: the session keeps running,
  // so a client retries instead of treating the rename as applied.
  if (error instanceof WebRpcError && RETRIABLE_SESSION_CODES[error.code]) {
    return Response.json({ error: error.message, code: error.code }, { status: 503 });
  }
  // A command timeout leaves the completion unknown. Nothing was written here
  // and the child still owns the file, so the client retries and re-reads the
  // title instead of assuming the rename stuck.
  if (error instanceof RpcCommandTimeoutError) {
    return Response.json(
      { error: "The session did not confirm the change in time. It keeps running — retry shortly.", code: "session_slow" },
      { status: 503 },
    );
  }
  if (error instanceof RequestBodyTooLargeError) {
    return Response.json({ error: "Request body is too large", code: "request_too_large" }, { status: 413 });
  }
  if (error instanceof SyntaxError) {
    return Response.json({ error: "Invalid JSON request body", code: "invalid_json" }, { status: 400 });
  }
  // A host link failure keeps its status: 503 offline, 504 timeout. A live
  // wrapper whose link dropped answers 503 `{hostOffline: true}` plus its
  // `delivery` ("refused": nothing left this server).
  if (error instanceof HostOpError || (error instanceof WebRpcError && error.code === "host_offline")) return apiErrorResponse(error);
  if (error instanceof SessionPinLimitError || error instanceof UnknownSessionCategoryError) {
    return Response.json({ error: error.message, code: error.code }, { status: 409 });
  }
  console.error("[api/sessions]", error);
  return Response.json({ error: "Session request failed", code: "session_request_failed" }, { status: 500 });
}

/** `?meta=1` against a daemon that predates the option: it ignores `meta` and
 *  answers the full transcript. Derive the navigation shape from it — the same
 *  context supplies the branch metadata — so the client never receives the
 *  second copy. `lastMessageAt` stays absent: that daemon never scanned it. */
function navigationShape(value: SessionReadValue): SessionReadValue {
  if (!value.context) return value;
  return {
    ...value,
    info: {
      ...value.info,
      model: value.context.model,
      thinkingLevel: value.context.thinkingLevel,
      observedThinkingLevel: value.context.observedThinkingLevel,
      configuredThinkingLevel: value.context.configuredThinkingLevel,
    },
    context: null,
  };
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const timing = createServerTiming();
  try {
    const resolved = await timing.timeAsync("host-lookup", () => resolveSessionHostOr404(id));
    if ("response" in resolved) return withServerTiming(resolved.response, timing);

    const searchParams = new URL(req.url).searchParams;
    const meta = searchParams.get("meta") === "1";
    const includeState = searchParams.has("includeState");
    // `?includeState=alive` opts into the split liveness shape; every other
    // value (including bare `?includeState`) keeps the historical meaning.
    const stateAlive = searchParams.get("includeState") === "alive";
    // `?saved=<count>.<rows hash>.<tree hash>` names the copy the browser holds; the session's host leaves its rows
    // out of the answer. Anything but that exact form is no copy: a whole answer, as with `?meta=1`, which has no
    // transcript to leave out.
    const saved = parseSavedParam(searchParams.get("saved"));
    const read = await timing.timeAsync("host-read", () => resolved.host.sessionOps.readSession(id, {
      deferThinking: searchParams.has("deferThinking"),
      deferMedia: searchParams.has("deferMedia"),
      deferBodies: searchParams.has("deferBodies"),
      meta,
      // `?tree=slim`: tree entries cut to what the branch navigator reads.
      slimTree: searchParams.get("tree") === "slim",
      ...(saved && !meta ? { saved } : {}),
    }));
    if (!read.ok) return withServerTiming(opErrorResponse(read), timing);
    // A daemon that predates `meta` ignores the option and answers the full
    // transcript; derive the navigation shape here so the client never gets it.
    const value = meta ? navigationShape(read.value) : read.value;
    // The saved copy was used: a zero-length span, so a load timing tells that answer from a whole one.
    if (value.savedCount !== undefined) timing.add("saved-used", 0);

    // ?includeState=1 inlines the wrapper's live agent state (same shape as
    // GET /api/agent/[id]) so the client's post-turn refresh is one request
    // instead of two. On a get_state failure the field is omitted entirely —
    // callers treat a missing `agent` as "fetch it separately".
    //
    // The historical shape says `running: true` for any live wrapper, idle
    // included (that is what /api/agent and /state answer). The idle/running
    // split is opt-in (`?includeState=alive`), so an existing caller keeps its
    // meaning: `running` there is the child's liveness, not a turn in flight.
    let agent: { running: boolean; alive?: boolean; state?: unknown } | undefined;
    if (includeState) {
      agent = await timing.timeAsync("agent-state", async () => {
        const rpc = getRpcSession(id);
        if (rpc?.isAlive()) {
          try {
            const state = await rpc.send({ type: "get_state" });
            // The child can exit between its reply and this line: its state is
            // stale then, so answer the not-live shape instead of reporting it.
            if (rpc.isAlive()) {
              return stateAlive
                ? { running: rpc.isRunning(), alive: true, state }
                : { running: true, state };
            }
            return stateAlive ? { running: false, alive: false } : { running: false };
          } catch (error) {
            // A reset child cannot be spinning: answer the same not-live shape
            // the state route reports so the spinner ends.
            if (error instanceof WebRpcError && error.code === "session_unresponsive") {
              return stateAlive ? { running: false, alive: false } : { running: false };
            }
            // Leave agent unset; the session payload is still valid without it.
            return undefined;
          }
        }
        return stateAlive ? { running: false, alive: false } : { running: false };
      });
    }

    // The idempotent navigation/state refresh carries the same outbox snapshot
    // as GET /api/sessions/[id]/state, so a tab learns held messages without a
    // second request.
    let outbox: Record<string, unknown> | undefined;
    if (meta && includeState) {
      const { entries, settledIds, ...settlements } = outboxSnapshot(id);
      outbox = { outbox: entries, outboxScope: outboxScope(), outboxSettledIds: settledIds, ...settlements };
    }

    // ?meta=1 is the navigation shape: the tree and leaf the native client
    // reads from this route, without a second transcript copy. `context` is
    // omitted entirely (not null) so clients keyed on its presence keep their
    // historical shape; the transcript comes from /api/sessions/[id]/context.
    const { context, ...navigation } = value;
    const bodyJson = timing.time("serialise", () => JSON.stringify({
      sessionId: id,
      ...navigation,
      ...(context ? { context } : {}),
      ...(agent ? { agent } : {}),
      ...(outbox ?? {}),
    }));
    // X-Body-Bytes: the answer goes out compressed, so the loading screen gets its full size from here.
    const headers: Record<string, string> = { "Content-Type": "application/json", "X-Body-Bytes": String(Buffer.byteLength(bodyJson)) };
    // An answer to a `saved` request depends on that copy: it is that request's alone.
    if (saved) headers["Cache-Control"] = "no-store";
    return withServerTiming(new Response(bodyJson, { headers }), timing);
  } catch (error) {
    return sessionsErrorResponse(error);
  }
}

// PATCH /api/sessions/[id]  body: { name?: string, pinned?: boolean, pinBefore?: string | null, worker?: boolean, category?: string | null }
// (name, pinned, worker or category). category gives the session a category, or
// clears it (null).
// pinBefore (with pinned: true only) places the pin just before that pinned
// session, or last when null, moving it if it is already pinned. worker marks
// the session as one an orchestrator started (true) or as not one (false), so
// the sidebar folds it or lists it whatever its first message looks like.
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const body = await parseJsonWithinLimit<{ name?: unknown; pinned?: unknown; pinBefore?: unknown; worker?: unknown; category?: unknown }>(req, 64 * 1024);
    const pinned = body.pinned;
    if (pinned !== undefined && typeof pinned !== "boolean") {
      return Response.json({ error: "pinned must be a boolean", code: "invalid_session_pinned" }, { status: 400 });
    }
    const worker = body.worker;
    if (worker !== undefined && typeof worker !== "boolean") {
      return Response.json({ error: "worker must be a boolean", code: "invalid_session_worker" }, { status: 400 });
    }
    const category = body.category;
    if (category !== undefined && category !== null && (typeof category !== "string" || category === "" || category.length > 64)) {
      return Response.json({ error: "category must be a category id or null", code: "invalid_session_category" }, { status: 400 });
    }
    const rawPinBefore = body.pinBefore;
    const pinBefore = rawPinBefore === null || typeof rawPinBefore === "string" ? rawPinBefore : undefined;
    if (rawPinBefore !== undefined && (pinned !== true || pinBefore === undefined || pinBefore === "" || (pinBefore?.length ?? 0) > 256)) {
      return Response.json({ error: "pinBefore must be a session id or null, sent with pinned: true", code: "invalid_session_pin_before" }, { status: 400 });
    }
    // name is optional only in a request that changes a pin, worker mark or category.
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (body.name !== undefined || (pinned === undefined && worker === undefined && category === undefined)) {
      if (!name) return Response.json({ error: "name is required", code: "session_name_required" }, { status: 400 });
    }
    if (pinned !== undefined) {
      // Unpinning always succeeds so a stale pin can be cleared; pinning needs
      // a session that exists (on any host, or live before its first flush).
      if (pinned) {
        const resolved = await resolveSessionHostOr404(id);
        if ("response" in resolved) return resolved.response;
        const existing = new Set([id, ...(await listSessionsAllHosts()).map((s) => s.id), ...getRunningRpcSessions().map((s) => s.id)]);
        const exists = (pin: string) => existing.has(pin);
        if (pinBefore === undefined) setSessionPinned(id, true, exists);
        else placeSessionPin(id, pinBefore, exists);
      } else {
        setSessionPinned(id, false);
      }
    }
    if (worker !== undefined) setSessionWorkerMarked(id, worker ? "worker" : "not-worker");
    if (category !== undefined) {
      // Like a pin: clearing always succeeds; setting needs a session that exists.
      if (category !== null) {
        const resolved = await resolveSessionHostOr404(id);
        if ("response" in resolved) return resolved.response;
      }
      setSessionCategory(id, category);
    }
    if (!name) return Response.json({ ok: true, ...(pinned !== undefined ? { pinned } : {}), ...(worker !== undefined ? { worker } : {}), ...(category !== undefined ? { category } : {}) });
    // A running omp process owns its session file; route the rename through it
    // so the in-memory title cannot clobber ours on the next flush. This runs
    // before the path check because omp does not create the session file until
    // the history holds an assistant message.
    let renamed = false;
    const rpc = getRpcSession(id);
    if (rpc?.isAlive?.() && typeof rpc.send === "function") {
      try {
        await rpc.send({ type: "set_session_name", name });
        renamed = true;
      } catch (error) {
        // The file fallback is only for "nothing was applied": omp answered
        // with a rejection (`RpcCommandError`), or the child died before
        // answering, so no live process can flush over our write. Everything
        // else keeps its own answer: a timeout leaves the completion unknown
        // while the child still owns the file, and a busy/restarting/offline
        // session is retried by the client instead of being written behind
        // omp's back (its next flush would clobber the slot).
        if (error instanceof RpcCommandError) {
          // omp rejected the command outright; fall through to the file.
        } else if (error instanceof RpcCommandTimeoutError || error instanceof WebRpcError) {
          throw error;
        } else if (rpc.isAlive?.()) {
          throw error;
        }
      }
    }
    if (!renamed) {
      const resolved = await resolveSessionHostOr404(id);
      if ("response" in resolved) return resolved.response;
      // Resolution awaited: an Edit may have started on the current wrapper
      // since the failed native rename. Never bypass its fence with a file write.
      if (getRpcSession(id)?.isEditingHistory()) {
        throw new WebRpcError("Wait for the history edit to finish", "session_busy");
      }
      const result = await resolved.host.sessionOps.renameSessionFile(id, name);
      if (!result.ok) return opErrorResponse(result);
      invalidateHostSessionList(resolved.host.id);
      return Response.json({ ok: true });
    }
    invalidateSessionCaches();
    return Response.json({ ok: true });
  } catch (error) {
    return sessionsErrorResponse(error);
  }
}

// DELETE /api/sessions/[id]
export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const resolved = await resolveSessionHostOr404(id);
    if ("response" in resolved) return resolved.response;
    // Await the child's exit before unlinking: omp flushes session state on
    // shutdown and would recreate the file if it were still running.
    // Disposing a child behind a down link would wait for the link to return.
    const offline = hostOfflineResponse(resolved.host);
    if (offline) return offline;
    const live = getRpcSession(id);
    if (!live?.hostOwnedLifecycle) await live?.destroyAndWait?.("delete", true);
    // Live children are skipped by the re-parent rewrite: their omp process
    // owns the file and would clobber it on its next flush.
    const result = await resolved.host.sessionOps.deleteSession(id, getLiveRpcSessionIds());
    if (!result.ok) return opErrorResponse(result);
    // Remove only this deleted session's content-free retry-lineage metadata.
    try {
      forgetSessionReplacementMappings(id);
    } catch (error) {
      console.warn(`[omp-web] could not clear deleted-session retry metadata: ${error instanceof Error ? error.message : String(error)}`);
    }
    invalidateHostSessionList(resolved.host.id);
    clearExitedRpcSession(id);
    try {
      removeSessionWatches(id);
    } catch (error) {
      // The delete succeeded; a watch left behind ends at the outbox's 404 for this session.
      console.warn(`[omp-web] GitHub watches of ${id} were not removed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      removeSessionWakeups(id);
    } catch (error) {
      // The delete succeeded; a wake-up left behind ends at the outbox's 404 for this session.
      console.warn(`[omp-web] wake-ups of ${id} were not removed: ${error instanceof Error ? error.message : String(error)}`);
    }
    forgetSessionPins([id]);
    forgetSessionWorkerMarks([id]);
    forgetSessionCategories([id]);
    forgetNotificationLevels([id]);
    forgetSessionProtection([id]);
    return Response.json({ ok: true, ...result.value });
  } catch (error) {
    return sessionsErrorResponse(error);
  }
}
