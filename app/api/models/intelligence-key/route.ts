import { intelligenceKeyStatus, isValidIntelligenceKey, saveIntelligenceKey } from "@/lib/model-intelligence";
import { isRecord } from "@/lib/type-guards";

const MAX_KEY_LENGTH = 256;

/** GET /api/models/intelligence-key — whether a key is set (never the key itself). */
export function GET() {
  return Response.json(intelligenceKeyStatus());
}

/**
 * PUT /api/models/intelligence-key { key } — keep Artificial Analysis's key on
 * this server; an empty key removes it. Waits up to 8 s for the score fetch:
 * the answer adds `refresh`: { state: "ok", models } | { state: "rejected" } |
 * { state: "failed" } | { state: "loading" }.
 */
export async function PUT(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON request body", code: "invalid_json" }, { status: 400 });
  }
  if (!isRecord(body) || typeof body.key !== "string") {
    return Response.json({ error: "key must be a string", code: "invalid_key" }, { status: 400 });
  }
  const key = body.key.trim();
  if (key.length > MAX_KEY_LENGTH) {
    return Response.json({ error: `key must be at most ${MAX_KEY_LENGTH} characters`, code: "invalid_key" }, { status: 400 });
  }
  if (key && !isValidIntelligenceKey(key)) {
    return Response.json({ error: "key must be printable ASCII without spaces", code: "invalid_key" }, { status: 400 });
  }
  try {
    return Response.json(await saveIntelligenceKey(key));
  } catch {
    return Response.json({ error: "The key could not be saved", code: "key_unavailable" }, { status: 503 });
  }
}
