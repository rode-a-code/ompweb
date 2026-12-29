import { apiErrorResponse, opErrorResponse, resolveSessionHostOr404 } from "@/lib/api-utils";

/** Full body of a deferred tool call row: the assistant entry's toolCall input (`?toolCallId=` selects the block) and
 * the matching tool result's full content and details. */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string; entryId: string }> },
) {
  const { id, entryId } = await params;
  const toolCallId = new URL(req.url).searchParams.get("toolCallId");
  if (toolCallId !== null && toolCallId.length === 0) {
    return Response.json({ error: "Invalid toolCallId", code: "invalid_tool_call_id" }, { status: 400 });
  }
  try {
    const resolved = await resolveSessionHostOr404(id);
    if ("response" in resolved) return resolved.response;
    const result = await resolved.host.sessionOps.readToolBody(id, entryId, toolCallId ?? undefined);
    return result.ok ? Response.json(result.value) : opErrorResponse(result);
  } catch (error) {
    return apiErrorResponse(error);
  }
}
