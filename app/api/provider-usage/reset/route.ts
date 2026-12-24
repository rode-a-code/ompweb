import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { claimProviderReset, RESET_PROVIDERS, ResetClaimError } from "@/lib/provider-resets";
import { isApiRequestOriginAllowed, shouldCheckApiRequestOrigin } from "@/lib/request-security";
import { isRecord } from "@/lib/type-guards";

const noStore = { "cache-control": "no-store" };
const fail = (error: string, code: string, status: number) => Response.json({ error, code }, { status, headers: noStore });

/** POST /api/provider-usage/reset { provider, credentialId, creditId? } — spends one saved limit reset of a stored
 * account. It cannot be undone; 409 when the reset is gone or no longer the one named. */
export async function POST(request: Request) {
  if (shouldCheckApiRequestOrigin(request) && !isApiRequestOriginAllowed(request)) return fail("Cross-origin API requests are not allowed", "cross_origin_forbidden", 403);
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") return fail("Content-Type must be application/json", "unsupported_media_type", 415);
  try {
    const body = await parseJsonWithinLimit<unknown>(request, 4096);
    if (!isRecord(body) || typeof body.provider !== "string" || !RESET_PROVIDERS.has(body.provider)
      || !Number.isSafeInteger(body.credentialId) || (body.credentialId as number) < 0
      || (body.creditId !== undefined && (typeof body.creditId !== "string" || !body.creditId))) {
      return fail("A provider, its stored account and the reset are required", "invalid_reset_request", 400);
    }
    const message = await claimProviderReset({ provider: body.provider, credentialId: body.credentialId as number, creditId: body.creditId as string | undefined });
    return Response.json({ ok: true, message }, { headers: noStore });
  } catch (error) {
    if (error instanceof ResetClaimError) return fail(error.message, error.code, error.status);
    if (error instanceof RequestBodyTooLargeError) return fail(error.message, "body_too_large", 413);
    if (error instanceof SyntaxError) return fail("Request body must be valid JSON", "invalid_json", 400);
    return fail("The reset could not be used", "reset_failed", 500);
  }
}
