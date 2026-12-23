import { hostsLoadedSessions } from "@/lib/hosts/hub";

/** GET /api/hosts/sessions — each host's loaded omp sessions and their memory, plus the web server's own memory. */
export async function GET() {
  try {
    const hosts = await hostsLoadedSessions();
    return Response.json({ hosts, serverMemoryBytes: process.memoryUsage().rss }, { headers: { "cache-control": "no-store" } });
  } catch {
    return Response.json({ error: "The linked-hosts registry (omp-web/hosts.json) cannot be read" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
