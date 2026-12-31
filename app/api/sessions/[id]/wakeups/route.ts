import { requestJson } from "@/lib/api-utils";
import { getRpcSession } from "@/lib/rpc-manager";
import { isRecord } from "@/lib/type-guards";
import { cancelWakeup, listSessionWakeups, triggerWakeupNow } from "@/lib/wakeups/store";
import { readAgentToolsEnabledFromDisk } from "@/lib/web-settings";

/** The body limit of the sibling session routes (PATCH /api/sessions/[id]). */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * POST /api/sessions/[id]/wakeups  body: { id, action: "cancel" | "now" } → { wakeups }: the session's pending
 * wake-ups after the action (lib/wakeups/). "cancel" drops one; "now" makes one due at once, and omp-web sends it
 * through the message outbox like any due wake-up, so it is still listed here. A wake-up being sent right now is
 * 409 `wakeup_sending`; "now" is 409 `agent_tools_disabled` while Agent tools is off (nothing is sent then, and
 * the wake-ups stay cancellable).
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  // A page may still hold the id the session had before omp moved it to a new one.
  const { id: requested } = await params;
  const id = getRpcSession(requested)?.sessionId ?? requested;
  const parsed = await requestJson(req, MAX_BODY_BYTES);
  if ("response" in parsed) return parsed.response;
  const body = isRecord(parsed.body) ? parsed.body : {};
  const wakeupId = typeof body.id === "string" ? body.id.trim() : "";
  if ((body.action !== "cancel" && body.action !== "now") || !wakeupId) {
    return Response.json({ error: "The request must name a wake-up and cancel it or wake it now.", code: "invalid_wakeup_action" }, { status: 400 });
  }
  if (body.action === "now" && !readAgentToolsEnabledFromDisk()) {
    return Response.json({ error: "Agent tools are off, so omp-web sends no wake-ups.", code: "agent_tools_disabled" }, { status: 409 });
  }
  const outcome = body.action === "cancel" ? cancelWakeup(id, wakeupId, Date.now()) : triggerWakeupNow(id, wakeupId, Date.now());
  if (outcome === "not_found") return Response.json({ error: "That wake-up is no longer pending.", code: "wakeup_not_found" }, { status: 404 });
  if (outcome === "sending") return Response.json({ error: "That wake-up is being sent right now.", code: "wakeup_sending" }, { status: 409 });
  return Response.json({ wakeups: listSessionWakeups(id) });
}
