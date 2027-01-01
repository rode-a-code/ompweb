import { MAX_SESSION_SEARCH_QUERY_LENGTH } from "@/lib/session-content-search";
import { searchSessionsAllHosts } from "@/lib/hosts/session-index";
import { lockViewFor } from "@/lib/session-lock-view";
import { requestOwner } from "@/lib/web-auth";

// GET /api/sessions/search?q= — NDJSON, one `{ scores }` line per batch of
// scanned sessions (empty batches too, so the scan keeps reaching the reader).
// Closing the request stops the scan after the batch being read (no resume).
export async function GET(req: Request, { disableIdleTimeout }: { disableIdleTimeout: () => void }) {
  const q = new URL(req.url).searchParams.get("q") ?? "";
  if (q.length > MAX_SESSION_SEARCH_QUERY_LENGTH) {
    return Response.json({ error: "Query too long", code: "query_too_long" }, { status: 400 });
  }
  const view = lockViewFor(requestOwner(req));
  const batches = searchSessionsAllHosts(q);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    // Pull-driven: the scan only advances while the client keeps reading.
    async pull(controller) {
      const next = await batches.next();
      if (next.done) controller.close();
      else {
        const scores = view
          ? Object.fromEntries(Object.entries(next.value).filter(([id]) => !view.session(id)))
          : next.value;
        controller.enqueue(encoder.encode(`${JSON.stringify({ scores })}\n`));
      }
    },
    async cancel() {
      await batches.return(undefined);
    },
  });
  disableIdleTimeout();
  // X-Accel-Buffering: nginx must pass batches through as they arrive.
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
}
