import { hostsLoadedSessions } from "@/lib/hosts/hub";
import { lockViewFor } from "@/lib/session-lock-view";
import { requestOwner } from "@/lib/web-auth";

/** GET /api/hosts/sessions — each host's loaded omp sessions and their memory, plus the web server's own memory. */
export async function GET(request: Request) {
  try {
    const hosts = await hostsLoadedSessions();
    const view = lockViewFor(requestOwner(request));
    const visible = view
      ? hosts.map((host) => host.loaded
        ? {
          ...host,
          loaded: {
            ...host.loaded,
            sessions: host.loaded.sessions.filter((session) => !(session.sessionId && view.session(session.sessionId)) && !view.path(host.id, session.cwd)),
          },
        }
        : host)
      : hosts;
    return Response.json({ hosts: visible, serverMemoryBytes: process.memoryUsage().rss }, { headers: { "cache-control": "no-store" } });
  } catch {
    return Response.json({ error: "The linked-hosts registry (omp-web/hosts.json) cannot be read" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
