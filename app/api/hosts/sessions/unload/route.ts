import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { unloadHostSession } from "@/lib/hosts/hub";
import { HostOpError } from "@/lib/hosts/link-protocol";
import { isApiRequestOriginAllowed, shouldCheckApiRequestOrigin } from "@/lib/request-security";
import { isRecord } from "@/lib/type-guards";

const noStore = { "cache-control": "no-store" };
const fail = (error: string, code: string, status: number) => Response.json({ error, code }, { status, headers: noStore });
function errorResponse(error: unknown): Response {
  if (error instanceof HostOpError) return fail(error.message, error.code, error.status);
  if (error instanceof RequestBodyTooLargeError) return fail(error.message, "body_too_large", 413);
  if (error instanceof SyntaxError) return fail("Request body must be valid JSON", "invalid_json", 400);
  return fail("The session could not be unloaded", "session_unload_failed", 500);
}

/** POST /api/hosts/sessions/unload { hostId, ch } — stops an idle session's omp once it exited; 409 while it runs or a terminal owns it. */
export async function POST(request: Request) {
  if (shouldCheckApiRequestOrigin(request) && !isApiRequestOriginAllowed(request)) return fail("Cross-origin API requests are not allowed", "cross_origin_forbidden", 403);
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") return fail("Content-Type must be application/json", "unsupported_media_type", 415);
  try {
    const body = await parseJsonWithinLimit<unknown>(request, 4096);
    if (!isRecord(body) || Object.keys(body).some((key) => !["hostId", "ch"].includes(key)) || typeof body.hostId !== "string" || !body.hostId
      || typeof body.ch !== "string" || !body.ch) {
      return fail("A host and a loaded session's channel are required", "invalid_unload_request", 400);
    }
    await unloadHostSession(body.hostId, body.ch);
    return Response.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return errorResponse(error);
  }
}
