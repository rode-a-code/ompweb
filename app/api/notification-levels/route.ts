import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { parseNotificationLevel, type NotificationLevels } from "@/lib/notification-levels";
import { loadNotificationLevels, setSessionNotificationLevel, setWorkspaceNotificationLevel } from "@/lib/notification-level-registry";
import { lockMarks } from "@/lib/session-lock";
import { lockViewFor, type LockView } from "@/lib/session-lock-view";
import { isRecord } from "@/lib/type-guards";
import { requestOwner } from "@/lib/web-auth";

const HEADERS = { "Cache-Control": "no-store" } as const;

/** What a locked browser gets: workspace keys name folders. */
function visibleLevels(view: LockView | null): NotificationLevels {
  const levels = loadNotificationLevels();
  if (!view) return levels;
  const { workspaces } = lockMarks();
  return {
    sessions: Object.fromEntries(Object.entries(levels.sessions).filter(([id]) => !view.session(id))),
    workspaces: Object.fromEntries(Object.entries(levels.workspaces).filter(([key]) => !workspaces.has(key))),
  };
}

/** PATCH { sessionId, level | null } or { workspaces, level | null } — set or
 *  clear one session's or workspace's notification level; answers all levels. */
export async function PATCH(req: Request) {
  try {
    const body = await parseJsonWithinLimit<unknown>(req, 4 * 1024);
    const level = isRecord(body) && Object.hasOwn(body, "level") && body.level !== null ? parseNotificationLevel(body.level) : null;
    const badLevel = isRecord(body) && Object.hasOwn(body, "level") && body.level !== null && level === null;
    const hasSession = isRecord(body) && Object.hasOwn(body, "sessionId");
    const hasWorkspaces = isRecord(body) && Object.hasOwn(body, "workspaces");
    const sessionId = hasSession ? (body as Record<string, unknown>).sessionId : undefined;
    const workspaces = hasWorkspaces ? (body as Record<string, unknown>).workspaces : undefined;
    const badSession = hasSession && (typeof sessionId !== "string" || sessionId.trim() === "" || sessionId.length > 512);
    const badWorkspaces = hasWorkspaces && (!Array.isArray(workspaces) || workspaces.length === 0
      || workspaces.some((key) => typeof key !== "string" || key.trim() === "" || key.length > 2048));
    if (!isRecord(body) || !Object.hasOwn(body, "level") || badLevel || hasSession === hasWorkspaces || badSession || badWorkspaces) {
      return Response.json({ error: "A session id or workspace keys with a valid level are required", code: "invalid_notification_level_request" }, { status: 400 });
    }
    if (typeof sessionId === "string") setSessionNotificationLevel(sessionId, level);
    else setWorkspaceNotificationLevel(workspaces as string[], level);
    return Response.json(visibleLevels(lockViewFor(requestOwner(req))), { headers: HEADERS });
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return Response.json({ error: "Request body is too large", code: "request_too_large" }, { status: 413 });
    }
    if (error instanceof SyntaxError) {
      return Response.json({ error: "Invalid JSON request body", code: "invalid_json" }, { status: 400 });
    }
    console.error("[api/notification-levels]", error);
    return Response.json({ error: "Could not save the notification levels", code: "notification_levels_failed" }, { status: 500 });
  }
}
