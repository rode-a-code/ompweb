import { getHost, listHosts } from "@/lib/hosts/hub";
import { LOCAL_HOST_ID } from "@/lib/hosts/registry";
import { invalidateHostSessionList } from "@/lib/hosts/session-index";
import { isApiRequestOriginAllowed, shouldCheckApiRequestOrigin } from "@/lib/request-security";
import { invalidateSessionListCache } from "@/lib/session-reader";

const noStore = { "cache-control": "no-store" };

/** POST /api/sessions/rescan — drops every cached session list and parsed transcript, here and on each host's daemon,
 * so the next list is read from disk again. For a stale entry the size and mtime checks did not catch. */
export async function POST(request: Request) {
  if (shouldCheckApiRequestOrigin(request) && !isApiRequestOriginAllowed(request)) {
    return Response.json({ error: "Cross-origin API requests are not allowed", code: "cross_origin_forbidden" }, { status: 403, headers: noStore });
  }
  invalidateSessionListCache();
  for (const id of [LOCAL_HOST_ID, ...listHosts().map((host) => host.id)]) {
    getHost(id)?.invalidateSessionLists();
    invalidateHostSessionList(id);
  }
  return Response.json({ ok: true }, { headers: noStore });
}
