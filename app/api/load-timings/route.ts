import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { appendLoadTiming, readLoadTimings } from "@/lib/load-timing-store";
import { isRecord } from "@/lib/type-guards";

const MAX_BODY_BYTES = 32 * 1024;

// GET /api/load-timings?limit=N — the newest load timing records, newest first.
export function GET(req: Request) {
  try {
    const rawLimit = new URL(req.url).searchParams.get("limit");
    const limit = rawLimit && /^\d+$/.test(rawLimit) ? Number(rawLimit) : 50;
    return Response.json({ records: readLoadTimings(limit) }, { headers: { "cache-control": "no-store" } });
  } catch {
    return Response.json({ error: "Could not read load timings", code: "load_timings_unavailable" }, { status: 500 });
  }
}

// POST /api/load-timings — one record rebuilt from the schema and appended to
// <agent dir>/omp-web/load-timings.jsonl with a server-side timestamp.
export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await parseJsonWithinLimit(req, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return Response.json({ error: "Load timing record is too large", code: "request_too_large" }, { status: 413 });
    }
    body = null;
  }
  if (!isRecord(body)) {
    return Response.json({ error: "A load timing record is required", code: "invalid_load_timing" }, { status: 400 });
  }
  const record = appendLoadTiming(body);
  if (!record) {
    return Response.json({ error: "Invalid load timing record", code: "invalid_load_timing" }, { status: 400 });
  }
  return Response.json({ written: 1 });
}
