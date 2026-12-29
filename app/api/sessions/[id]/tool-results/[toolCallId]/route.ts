import { apiErrorResponse, opErrorResponse, resolveSessionHostOr404 } from "@/lib/api-utils";

/** Full body of a deferred tool result: its content (images as media URLs) and raw details. */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string; toolCallId: string }> },
) {
  const { id, toolCallId } = await params;
  if (!toolCallId) {
    return Response.json({ error: "Invalid toolCallId", code: "invalid_tool_call_id" }, { status: 400 });
  }
  try {
    const resolved = await resolveSessionHostOr404(id);
    if ("response" in resolved) return resolved.response;
    const result = await resolved.host.sessionOps.readToolBody(id, undefined, toolCallId);
    return result.ok ? Response.json(result.value) : opErrorResponse(result);
  } catch (error) {
    return apiErrorResponse(error);
  }
}
