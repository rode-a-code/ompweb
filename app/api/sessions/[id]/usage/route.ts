import { apiErrorResponse, opErrorResponse, resolveSessionHostOr404 } from "@/lib/api-utils";
import { HostOpError } from "@/lib/hosts/link-protocol";

/**
 * GET /api/sessions/[id]/usage
 *
 * The session's usage from its files, whole: every branch, before and after
 * compactions, and each helper transcript of the session's directory (subagents,
 * advisors). Read on the owning host's daemon, which keeps a reader per
 * transcript so that a growing session is read only for what was appended.
 *
 * 404 until omp has written the session's file, 501 from a daemon that predates
 * the op: the context panel then shows the loaded messages' numbers, labelled
 * "since the last compaction". `complete: false` says the read stopped at its
 * budget and the next request reads on.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const resolved = await resolveSessionHostOr404(id);
    if ("response" in resolved) return resolved.response;
    const result = await resolved.host.sessionOps.readSessionUsage(id);
    return result.ok
      ? Response.json(result.value, { headers: { "Cache-Control": "no-store" } })
      : opErrorResponse(result);
  } catch (error) {
    if (error instanceof HostOpError) return apiErrorResponse(error);
    return Response.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
