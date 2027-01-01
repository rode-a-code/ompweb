import { getHost } from "@/lib/hosts/hub";
import { MaintenanceError, requestMaintenance } from "@/lib/hosts/maintenance-hub";
import { lockViewFor } from "@/lib/session-lock-view";
import { isRecord } from "@/lib/type-guards";
import { requestOwner } from "@/lib/web-auth";

/** Browser access stays behind the web gate; no application connection is needed. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const headers = { "cache-control": "no-store" };
  if (!getHost(id)) return Response.json({ error: "Unknown host", code: "host_not_found" }, { status: 404, headers });
  try {
    const op = new URL(request.url).searchParams.get("sessions") === "1" ? "listSessions" : "status";
    const result = await requestMaintenance(id, op, {});
    const view = lockViewFor(requestOwner(request));
    if (!view) return Response.json(result, { headers });
    const rowHidden = (row: unknown): boolean => {
      if (!isRecord(row)) return false;
      return (typeof row.id === "string" && view.session(row.id)) || (typeof row.cwd === "string" && view.path(id, row.cwd));
    };
    if (Array.isArray(result)) return Response.json(result.filter((row) => !rowHidden(row)), { headers });
    if (isRecord(result) && Array.isArray(result.sessions)) {
      return Response.json({ ...result, sessions: result.sessions.filter((row) => !rowHidden(row)) }, { headers });
    }
    return Response.json(result, { headers });
  } catch (error) {
    if (error instanceof MaintenanceError) return Response.json({ error: error.message, code: error.code }, { status: error.status, headers });
    return Response.json({ error: "The host maintenance request failed", code: "maintenance_failed" }, { status: 500, headers });
  }
}
