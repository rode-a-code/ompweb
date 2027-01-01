import { buildSessionContext } from "@/lib/session-reader";
import { apiErrorResponse, ifNoneMatchSatisfied, opErrorResponse, resolveSessionHostOr404, strongEtag } from "@/lib/api-utils";
import { createServerTiming, withServerTiming } from "@/lib/load-timing";
import { getRpcSession } from "@/lib/rpc-manager";
import { MAX_SYNC_MESSAGES, parseHistoryCursor, selectSessionHistory, type SessionHistoryCursor, type SessionHistoryPage, type SessionSyncResponse } from "@/lib/session-sync";
import { isRecord } from "@/lib/type-guards";
import { isOwnPromptMessage, sessionPromptRow, type SessionPromptRow } from "@/lib/prompt-timeline";

/**
 * Serialize once, key the validator on those exact bytes: the ETag cannot
 * disagree with the body, and it covers everything that shapes it (branch,
 * options, live stream snapshot) without this route needing the file's
 * identity — which a remote host would not expose to this process.
 */
function jsonBodyResponse(req: Request, body: unknown, cacheControl: "no-store" | null = null): Response {
  const text = JSON.stringify(body);
  const etag = strongEtag(text);
  const headers: Record<string, string> = { ETag: etag };
  if (cacheControl) headers["Cache-Control"] = cacheControl;
  if (ifNoneMatchSatisfied(req.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(text, {
    headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(text)), ...headers },
  });
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const timing = createServerTiming();
  const respond = (body: unknown, cacheControl: "no-store" | null = null): Response =>
    withServerTiming(timing.time("serialise", () => jsonBodyResponse(req, body, cacheControl)), timing);
  const url = new URL(req.url);
  const leafId = url.searchParams.get("leafId") ?? undefined;
  const deferThinking = url.searchParams.has("deferThinking");
  const deferToolResultImages = url.searchParams.has("deferMedia");
  const deferToolBodies = url.searchParams.has("deferBodies");
  const shownOnly = url.searchParams.has("shown");
  // Read-only transcript mode: include entries omitted from the active agent context.
  const includePreCompaction = url.searchParams.has("includePreCompaction");
  const sync = url.searchParams.get("sync");
  const boundary = url.searchParams.get("boundary");
  // Prompt timeline: every own prompt of the leaf's branch, earlier history included.
  const prompts = url.searchParams.has("prompts");
  if (prompts && (url.searchParams.get("prompts") !== "1" || url.searchParams.getAll("prompts").length !== 1)) {
    return Response.json({ error: "Invalid prompts mode", code: "invalid_prompts" }, { status: 400 });
  }
  if (prompts && (sync !== null || boundary !== null || shownOnly)) {
    return Response.json({ error: "Prompts mode cannot be combined with other context modes", code: "invalid_prompts_options" }, { status: 400 });
  }
  if (shownOnly && (sync !== null || boundary !== null)) {
    return Response.json({ error: "Shown mode requires the full context read", code: "invalid_shown_options" }, { status: 400 });
  }
  if (boundary !== null) {
    if (boundary !== "1" || url.searchParams.getAll("boundary").length !== 1) {
      return Response.json({ error: "Invalid boundary mode", code: "invalid_boundary" }, { status: 400 });
    }
    if (["sync", "leafId", "includePreCompaction", "cursor", "limit"].some((option) => url.searchParams.has(option))) {
      return Response.json({ error: "Boundary mode requires the current active context", code: "invalid_boundary_options" }, { status: 400 });
    }
  }
  let cursor: SessionHistoryCursor | null = null;
  let limit = MAX_SYNC_MESSAGES;
  if (sync !== null && sync !== "1") {
    return Response.json({ error: "Invalid sync mode", code: "invalid_sync" }, { status: 400 });
  }
  if (sync === "1") {
    try {
      cursor = parseHistoryCursor(url.searchParams.get("cursor"));
    } catch {
      return Response.json({ error: "Invalid history cursor", code: "invalid_sync_cursor" }, { status: 400 });
    }
    const rawLimit = url.searchParams.get("limit");
    if (rawLimit !== null) {
      limit = Number(rawLimit);
      if (!/^[1-9]\d*$/.test(rawLimit) || !Number.isInteger(limit) || limit > MAX_SYNC_MESSAGES) {
        return Response.json({ error: "Invalid history page limit", code: "invalid_sync_limit" }, { status: 400 });
      }
    }
  }

  try {
    const resolved = await timing.timeAsync("host-lookup", () => resolveSessionHostOr404(id));
    // A live session resolves to its host even before its file exists; the host then answers 404.
    const result = "response" in resolved ? resolved : await timing.timeAsync("host-read", () => resolved.host.sessionOps.readContext(id, leafId, {
      // Prompts mode passes the defer flags and full history so an old daemon's whole-context answer maps.
      deferThinking: prompts || deferThinking,
      deferMedia: prompts || deferToolResultImages,
      deferBodies: prompts || deferToolBodies,
      includePreCompaction: prompts || includePreCompaction,
      boundary: boundary === "1",
      sync: sync === "1" ? { cursor, limit } : null,
      shownOnly,
      ...(prompts ? { prompts: true } : {}),
    }));
    if ("response" in result || !result.ok) {
      // OMP may not create the file until the first assistant message is
      // committed. A live wrapper can still recover that first partial reply,
      // and its persisted boundary is empty (the next prompt must not 404).
      // Never replace previously confirmed history when its file is missing.
      const notFound = "response" in result ? result.response.status === 404 : result.status === 404;
      const session = notFound && (boundary === "1" || (sync === "1" && !cursor?.lastEntryId && leafId === undefined)) ? getRpcSession(id) : undefined;
      if (session?.isAlive() && !(await session.host.sessionFileExists(session.sessionFile))) {
        if (boundary === "1") {
          return respond({ entryIds: [] }, "no-store");
        }
        const response: SessionSyncResponse = {
          ...selectSessionHistory(buildSessionContext([]), cursor, limit),
          sessionId: id,
          leafId: null,
          live: session.getStreamSnapshot(),
        };
        return respond(response, "no-store");
      }
      return "response" in result ? withServerTiming(result.response, timing) : withServerTiming(opErrorResponse(result), timing);
    }
    if (prompts) {
      const value = result.value;
      if (isRecord(value) && Array.isArray(value.prompts)) {
        return respond({ prompts: value.prompts }, "no-store");
      }
      // A daemon from before the prompts option answered with the full pre-compaction context.
      if (isRecord(value) && isRecord(value.context)) {
        const messages = Array.isArray(value.context.messages) ? value.context.messages : [];
        const ids = Array.isArray(value.context.entryIds) ? value.context.entryIds : [];
        const rows: SessionPromptRow[] = [];
        for (let i = 0; i < messages.length; i += 1) {
          const message = messages[i];
          const entryId = ids[i];
          if (!isRecord(message) || typeof entryId !== "string" || entryId.length === 0) continue;
          if (!isOwnPromptMessage(message)) continue;
          const timestamp = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : null;
          rows.push(sessionPromptRow(entryId, message, timestamp));
        }
        return respond({ prompts: rows }, "no-store");
      }
      return Response.json({ error: "Session prompts are unavailable", code: "host_bad_result" }, { status: 502 });
    }
    if (boundary === "1") {
      return respond(result.value, "no-store");
    }
    if (sync === "1") {
      const page = result.value as { history: SessionHistoryPage; leafId: string | null; tipId: string | null };
      // Sample AFTER the disk read: a quiet active run still supplies its most
      // recent partial output, and events arriving during the read win.
      const session = getRpcSession(id);
      const live = session?.isAlive() && (leafId === undefined || leafId === page.tipId)
        ? session.getStreamSnapshot()
        : null;
      const response: SessionSyncResponse = { ...page.history, sessionId: id, leafId: page.leafId, live };
      return respond(response, "no-store");
    }
    return respond(result.value);
  } catch (error) {
    return apiErrorResponse(error);
  }
}
