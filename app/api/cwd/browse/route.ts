import { apiErrorResponse, opErrorResponse, resolveWorkspaceHost } from "@/lib/api-utils";
import { lockViewFor, lockedResponse } from "@/lib/session-lock-view";
import { requestOwner } from "@/lib/web-auth";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const resolved = await resolveWorkspaceHost(params.get("hostId") ?? undefined, null);
    if ("response" in resolved) return resolved.response;
    const result = await resolved.host.workspaceOps.browseDirectories(params.get("path"));
    if (!result.ok) return opErrorResponse(result);
    const view = lockViewFor(requestOwner(request));
    if (!view) return Response.json(result.value);
    const value = result.value;
    if ("drives" in value) return Response.json(value);
    if (view.path(resolved.host.id, value.path)) return lockedResponse();
    return Response.json({
      ...value,
      parentPath: value.parentPath && !view.path(resolved.host.id, value.parentPath) ? value.parentPath : null,
      directories: value.directories.filter((entry) => !view.path(resolved.host.id, entry.path)),
    });
  } catch (error) { return apiErrorResponse(error); }
}
