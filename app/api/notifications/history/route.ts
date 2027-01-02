import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { clearHistory, listHistory, markHistoryRead, removeHistory } from "@/lib/notification-store";
import { lockViewFor, type LockView } from "@/lib/session-lock-view";
import { isRecord } from "@/lib/type-guards";
import { requestOwner } from "@/lib/web-auth";

const MAX_BODY_BYTES = 32 * 1024;
const MAX_IDS = 100;
const MAX_ID_LENGTH = 256;

const invalid = () => Response.json({ error: "Invalid history request", code: "invalid_history_request" }, { status: 400 });
const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH;

function hiddenEntryIds(view: LockView | null): Set<string> {
  const hidden = new Set<string>();
  if (!view) return hidden;
  for (const entry of listHistory()) {
    const { event } = entry;
    if (view.session(event.sessionId) || (event.aliases ?? []).some((alias) => view.session(alias))
      || (event.job !== undefined && view.path(event.job.hostId, event.job.cwd))) hidden.add(entry.id);
  }
  return hidden;
}

/** GET /api/notifications/history — every visible entry, newest first. */
export async function GET(req: Request) {
  const view = lockViewFor(requestOwner(req));
  const hidden = hiddenEntryIds(view);
  const entries = listHistory();
  return Response.json({ entries: view ? entries.filter((entry) => !hidden.has(entry.id)) : entries });
}

/** PATCH /api/notifications/history { ids } — mark entries read. A client marks what it shows, never entries it has not seen. */
export async function PATCH(req: Request) {
  let body: unknown;
  try {
    body = await parseJsonWithinLimit<unknown>(req, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return Response.json({ error: "History request is too large", code: "request_too_large" }, { status: 413 });
    return invalid();
  }
  if (!isRecord(body) || !Array.isArray(body.ids) || body.ids.length > MAX_IDS || !body.ids.every(isId)) return invalid();
  const hidden = hiddenEntryIds(lockViewFor(requestOwner(req)));
  markHistoryRead(hidden.size > 0 ? body.ids.filter((id) => !hidden.has(id)) : body.ids);
  return Response.json({ ok: true });
}

/**
 * DELETE /api/notifications/history?id=<id> removes one entry; ?all=1 clears the history.
 * Never a body: proxies may drop one, and a lost id must not become "clear everything".
 */
export async function DELETE(req: Request) {
  const params = new URL(req.url).searchParams;
  const id = params.get("id");
  const view = lockViewFor(requestOwner(req));
  if (isId(id)) {
    const hidden = hiddenEntryIds(view);
    if (!hidden.has(id)) removeHistory(id);
  } else if (id === null && params.get("all") === "1") {
    if (!view) clearHistory();
    else {
      const hidden = hiddenEntryIds(view);
      for (const entry of listHistory()) if (!hidden.has(entry.id)) removeHistory(entry.id);
    }
  } else return invalid();
  return Response.json({ ok: true });
}
