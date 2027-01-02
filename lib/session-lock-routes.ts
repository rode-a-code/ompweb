import { homedir } from "node:os";
import { join } from "node:path";
import { repositoryKey } from "./git-clone";
import { filePathFromSegments } from "./file-authorization";
import { listArchivedSessionInfos } from "./omp/archive";
import { getHost, hostsLoadedSessions } from "./hosts/hub";
import { loadPools } from "./hosts/pools";
import { LOCAL_HOST_ID } from "./hosts/registry";
import { hostForSessionId } from "./hosts/session-index";
import { isRecord } from "./type-guards";
import type { ArchivedSessionInfo } from "./types";
import { lockViewFor, lockedResponse, sessionKnown, type LockView } from "./session-lock-view";
import { requestOwner } from "./web-auth";
import type { MarkedPlace } from "./workspace-mark";

// The lock gate's route table: every key of server/routes.ts ROUTE_MODULES is
// listed here, either "open" (no session data), "filtered" (the handler
// filters with lockViewFor), or an extractor of the sessions, paths and
// workspaces a request names so the gate can answer 423 before the handler.

export interface LockTargets {
  sessions?: string[];
  paths?: { hostId?: string; path: string }[];
  workspaces?: MarkedPlace[];
}

export type LockRouteRule =
  | "open"
  | "filtered"
  | ((request: Request, params: Record<string, string | string[]>, method: string) => LockTargets | Promise<LockTargets>);

function param(params: Record<string, string | string[]>, name: string): string | undefined {
  const value = params[name];
  return typeof value === "string" ? value : undefined;
}

/** Reads a clone of a JSON body, so the handler still gets the whole request. Never called for open routes or
 * when nothing is hidden for the owner. */
async function jsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = await request.clone().json();
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function addPath(targets: LockTargets, hostId: string | undefined, path: unknown): void {
  if (typeof path === "string" && path) (targets.paths ??= []).push({ hostId, path });
}

function addSession(targets: LockTargets, id: unknown): void {
  if (typeof id === "string" && id) (targets.sessions ??= []).push(id);
}

function addWorkspace(targets: LockTargets, poolId: unknown, projectId: unknown): void {
  if (typeof poolId === "string" && poolId && typeof projectId === "string" && projectId) {
    (targets.workspaces ??= []).push({ poolId, projectId });
  }
}

function queryTargets(request: Request, names: { paths?: string[]; sessions?: string[] }): LockTargets {
  const query = new URL(request.url).searchParams;
  const hostId = query.get("hostId") ?? undefined;
  const targets: LockTargets = {};
  for (const name of names.paths ?? []) addPath(targets, hostId, query.get(name));
  for (const name of names.sessions ?? []) addSession(targets, query.get(name));
  return targets;
}

async function bodyTargets(request: Request, names: { paths?: string[]; sessions?: string[] }): Promise<LockTargets> {
  const body = await jsonBody(request);
  if (!body) return {};
  const hostId = typeof body.hostId === "string" ? body.hostId : undefined;
  const targets: LockTargets = {};
  for (const name of names.paths ?? []) addPath(targets, hostId, body[name]);
  for (const name of names.sessions ?? []) addSession(targets, body[name]);
  return targets;
}

const bySessionParam: LockRouteRule = (_request, params) => {
  const id = param(params, "id");
  return id ? { sessions: [id] } : {};
};

function isAbsoluteLike(path: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("/") || path.startsWith("\\\\");
}

/** Rebuild a workspace mark key as a place (keys are foldedHostProjectKey forms: local path, or hostId:path). */
function placeFromWorkspaceKey(key: string): MarkedPlace {
  const match = /^([^:/\\]{2,}):([\s\S]+)$/.exec(key);
  return match ? { hostId: match[1], path: match[2] } : { path: key };
}

async function notificationLevelsTargets(request: Request): Promise<LockTargets> {
  const body = await jsonBody(request);
  if (!body) return {};
  const targets: LockTargets = {};
  addSession(targets, body.sessionId);
  if (Array.isArray(body.workspaces)) {
    for (const key of body.workspaces) if (typeof key === "string" && key) (targets.workspaces ??= []).push(placeFromWorkspaceKey(key));
  }
  return targets;
}

/** A composer scope (`scope` of /api/stt): a session id, or `new:<cwd>` / `new:<hostId>:<cwd>`. */
function scopeTargets(scope: string | null): LockTargets {
  if (!scope) return {};
  if (!scope.startsWith("new:")) return { sessions: [scope] };
  const rest = scope.slice("new:".length);
  if (isAbsoluteLike(rest)) return { paths: [{ path: rest }] };
  const colon = rest.indexOf(":");
  if (colon > 0) {
    const hostId = rest.slice(0, colon);
    const path = rest.slice(colon + 1);
    if (isAbsoluteLike(path)) return { paths: [{ hostId, path }] };
  }
  return {};
}

async function projectsTargets(request: Request, _params: Record<string, string | string[]>, method: string): Promise<LockTargets> {
  if (method === "GET") return {};
  const body = await jsonBody(request);
  if (!body) return {};
  const hostId = typeof body.hostId === "string" ? body.hostId : undefined;
  const targets: LockTargets = {};
  const poolId = body.poolId;
  if (typeof poolId === "string") {
    if (typeof body.projectId === "string") addWorkspace(targets, poolId, body.projectId);
    if (method === "PATCH" && Array.isArray(body.updates)) {
      for (const entry of body.updates) if (isRecord(entry)) addWorkspace(targets, poolId, entry.projectId);
    }
    if (method === "POST" && typeof body.origin === "string") {
      // Registering an origin updates the matching pool project; hide it when that project is protected.
      try {
        const pool = loadPools().find((candidate) => candidate.id === poolId);
        const key = repositoryKey(body.origin);
        const match = pool?.projects.find((project) => project.origin === body.origin || (key !== null && repositoryKey(project.origin) === key));
        if (match) addWorkspace(targets, poolId, match.id);
      } catch {
        // An unreadable pool registry is the handler's to report.
      }
    }
    return targets;
  }
  if (method === "PATCH" && Array.isArray(body.updates)) {
    for (const entry of body.updates) if (isRecord(entry)) addPath(targets, hostId, entry.cwd);
  } else if (method === "POST" || method === "PATCH" || method === "DELETE") {
    addPath(targets, hostId, body.cwd);
  }
  return targets;
}

async function mcpTargets(request: Request, _params: Record<string, string | string[]>, method: string): Promise<LockTargets> {
  if (method === "PUT") return {};
  if (method === "GET") return queryTargets(request, { paths: ["cwd"], sessions: ["sessionId"] });
  const body = await jsonBody(request);
  if (!body) return {};
  const targets: LockTargets = {};
  if (method === "PATCH") addSession(targets, body.sessionId);
  else addPath(targets, undefined, body.cwd);
  return targets;
}

async function unloadTargets(request: Request): Promise<LockTargets> {
  const body = await jsonBody(request);
  if (!body || typeof body.hostId !== "string" || typeof body.ch !== "string") return {};
  try {
    const hostId = body.hostId;
    const row = (await hostsLoadedSessions()).find((entry) => entry.id === hostId);
    const loaded = row?.loaded?.sessions.find((entry) => entry.ch === body.ch);
    if (!loaded) return {};
    return { sessions: loaded.sessionId ? [loaded.sessionId] : [], paths: [{ hostId, path: loaded.cwd }] };
  } catch {
    return {};
  }
}

async function archiveTargets(request: Request): Promise<LockTargets> {
  const body = await jsonBody(request);
  if (!body || typeof body.key !== "string") return {};
  const hostId = typeof body.hostId === "string" && body.hostId ? body.hostId : LOCAL_HOST_ID;
  try {
    let archives: ArchivedSessionInfo[];
    if (hostId === LOCAL_HOST_ID) archives = await listArchivedSessionInfos();
    else {
      const host = getHost(hostId);
      if (!host) return {};
      archives = await host.sessionOps.listArchives();
    }
    const archive = archives.find((entry) => entry.key === body.key);
    if (!archive) return {};
    return { sessions: [archive.id], paths: [{ hostId, path: archive.cwd }] };
  } catch {
    // Offline host or unreadable archive: the handler answers.
    return {};
  }
}

async function importTargets(request: Request): Promise<LockTargets> {
  const body = await jsonBody(request);
  if (!body || typeof body.content !== "string") return {};
  for (const line of body.content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry: unknown = JSON.parse(line);
      if (isRecord(entry) && entry.type === "session" && typeof entry.cwd === "string" && entry.cwd) {
        return { paths: [{ path: entry.cwd }] };
      }
    } catch {
      // A malformed line is the handler's 400.
    }
  }
  return {};
}

async function filesTargets(request: Request, params: Record<string, string | string[]>, method: string): Promise<LockTargets> {
  const query = new URL(request.url).searchParams;
  const segments = Array.isArray(params.path) ? params.path : [];
  let bodyHost: string | undefined;
  if (method === "POST") {
    const body = await jsonBody(request);
    if (body && typeof body.hostId === "string") bodyHost = body.hostId;
  }
  const hostId = query.get("hostId") ?? bodyHost;
  const targets: LockTargets = {};
  const sessionId = query.get("sessionId");
  if (sessionId) addSession(targets, sessionId);
  if (segments.length > 0) {
    if (segments[0] === "~") {
      if (hostId === undefined || hostId === LOCAL_HOST_ID) addPath(targets, hostId, join(homedir(), ...segments.slice(1)));
    } else {
      try {
        addPath(targets, hostId, filePathFromSegments(segments));
      } catch {
        // Malformed segments: the handler's 400.
      }
    }
  }
  const root = query.get("root");
  if (root) addPath(targets, hostId, root);
  return targets;
}

function browsePath(hostId: string | undefined, raw: string): string {
  if (raw === "~" && (hostId === undefined || hostId === LOCAL_HOST_ID)) return homedir();
  if (raw.startsWith("~/") && (hostId === undefined || hostId === LOCAL_HOST_ID)) return join(homedir(), raw.slice(2));
  return raw;
}

function cwdBrowseTargets(request: Request): LockTargets {
  const query = new URL(request.url).searchParams;
  const hostId = query.get("hostId") ?? undefined;
  const path = query.get("path");
  const targets: LockTargets = {};
  if (path) addPath(targets, hostId, browsePath(hostId, path));
  return targets;
}

async function agentNewTargets(request: Request): Promise<LockTargets> {
  const body = await jsonBody(request);
  if (!body) return {};
  const targets: LockTargets = {};
  if (typeof body.poolId === "string" && typeof body.projectId === "string") addWorkspace(targets, body.poolId, body.projectId);
  else if (typeof body.cwd === "string") addPath(targets, typeof body.hostId === "string" ? body.hostId : undefined, body.cwd);
  return targets;
}

async function worktreesTargets(request: Request, _params: Record<string, string | string[]>, method: string): Promise<LockTargets> {
  if (method === "GET") return queryTargets(request, { paths: ["cwd"] });
  if (method === "POST") return bodyTargets(request, { paths: ["cwd"] });
  if (method === "DELETE") return bodyTargets(request, { paths: ["cwd", "path"] });
  return {};
}

async function worktreesCleanupTargets(request: Request): Promise<LockTargets> {
  const body = await jsonBody(request);
  if (!body) return {};
  const hostId = typeof body.hostId === "string" ? body.hostId : undefined;
  const targets: LockTargets = {};
  addPath(targets, hostId, body.cwd);
  for (const list of [body.keep, body.paths]) {
    if (!Array.isArray(list)) continue;
    for (const path of list) addPath(targets, hostId, path);
  }
  return targets;
}

async function gitBranchesTargets(request: Request, _params: Record<string, string | string[]>, method: string): Promise<LockTargets> {
  if (method === "GET") return queryTargets(request, { paths: ["cwd"] });
  if (method === "POST" || method === "PATCH") return bodyTargets(request, { paths: ["cwd"] });
  return {};
}

async function skillsTargets(request: Request, _params: Record<string, string | string[]>, method: string): Promise<LockTargets> {
  if (method === "GET") return queryTargets(request, { paths: ["cwd"] });
  if (method === "PATCH") return bodyTargets(request, { paths: ["cwd", "filePath"] });
  return {};
}

async function agentsTargets(request: Request, _params: Record<string, string | string[]>, method: string): Promise<LockTargets> {
  if (method === "GET") return queryTargets(request, { paths: ["cwd"] });
  return bodyTargets(request, { paths: ["cwd"] });
}

async function pluginsTargets(request: Request, _params: Record<string, string | string[]>, method: string): Promise<LockTargets> {
  if (method === "GET") return queryTargets(request, { paths: ["cwd"] });
  if (method === "POST") return bodyTargets(request, { paths: ["cwd"] });
  return {};
}

export const LOCK_ROUTES: Record<string, LockRouteRule> = {
  "agent/[id]/bash-output": (request, params) => {
    const id = param(params, "id");
    const query = new URL(request.url).searchParams;
    const targets: LockTargets = {};
    if (id) addSession(targets, id);
    addPath(targets, query.get("hostId") ?? undefined, query.get("path"));
    return targets;
  },
  "agent/[id]": bySessionParam,
  "agent/new": async (request) => agentNewTargets(request),
  "agents": async (request, params, method) => agentsTargets(request, params, method),
  "app-info": "open",
  "app-update/notes": "open",
  "app-update": "open",
  "auth/accounts/[provider]": "open",
  "auth/all-providers": "open",
  "auth/api-key/[provider]": "open",
  "auth/login/[provider]": "open",
  "auth/providers": "open",
  "cwd/browse": (request) => cwdBrowseTargets(request),
  "cwd/pick": "open",
  "cwd/picker": "open",
  "cwd/validate": (request) => bodyTargets(request, { paths: ["cwd"] }),
  "default-cwd": "open",
  "events": "open",
  "events/link": "open",
  "file-index": (request) => queryTargets(request, { paths: ["cwd"], sessions: ["sessionId"] }),
  "files/[...path]": async (request, params, method) => filesTargets(request, params, method),
  "git/branches": async (request, params, method) => gitBranchesTargets(request, params, method),
  "git/diff": (request) => queryTargets(request, { paths: ["cwd", "path"], sessions: ["sessionId"] }),
  "git/status": (request) => queryTargets(request, { paths: ["cwd"], sessions: ["sessionId"] }),
  "github-repo": (request) => queryTargets(request, { paths: ["cwd"] }),
  "home": "open",
  "hosts/broker/[...path]": "open",
  "hosts/cluster-config/file/[hash]": "open",
  "hosts/cluster-config/manifest": "open",
  "hosts/link": "open",
  "hosts/maintenance": "open",
  "hosts/resources": "open",
  "hosts/sessions": "filtered",
  "hosts/sessions/unload": async (request) => unloadTargets(request),
  "hosts": "filtered",
  "hosts/[id]/cluster": async (request, params, method) => {
    if (method !== "PUT") return {};
    const targets = await bodyTargets(request, { paths: ["projectsRoot"] });
    const hostId = param(params, "id");
    if (hostId && targets.paths) for (const target of targets.paths) target.hostId = hostId;
    return targets;
  },
  "hosts/[id]/maintenance": "filtered",
  "hosts/[id]/updates": "open",
  "jobs/[id]": "filtered",
  "jobs": "filtered",
  "load-timings": "open",
  "lock": "open",
  "manifest": "open",
  "mcp": async (request, params, method) => mcpTargets(request, params, method),
  "media/[hash]": "open",
  "model-roles": "open",
  "models-config/catalog": "open",
  "models-config": "open",
  "models-config/test": "open",
  "models": "open",
  "models/intelligence-key": "open",
  "notification-levels": (request) => notificationLevelsTargets(request),
  "notifications/answer": (request) => bodyTargets(request, { sessions: ["sessionId"] }),
  "notifications/devices": "open",
  "notifications/history": "filtered",
  "notifications/presence": "open",
  "notifications/test": "open",
  "omp-settings": "open",
  "omp-update": "open",
  "omp-version": "open",
  "plugins": async (request, params, method) => pluginsTargets(request, params, method),
  "projects/clone": (request, _params, method) => (method === "POST" ? bodyTargets(request, { paths: ["parent"] }) : {}),
  "projects": async (request, params, method) => projectsTargets(request, params, method),
  "provider-usage": "open",
  "provider-usage/reset": "open",
  "providers/enable": "open",
  "session-categories": "filtered",
  "sessions/[id]/archive": bySessionParam,
  "sessions/[id]/auto-name": bySessionParam,
  "sessions/[id]/context": bySessionParam,
  "sessions/[id]/entries/[entryId]/thinking": bySessionParam,
  "sessions/[id]/entries/[entryId]/tool-body": bySessionParam,
  "sessions/[id]/export": bySessionParam,
  "sessions/[id]/local-file": bySessionParam,
  "sessions/[id]/matches": bySessionParam,
  "sessions/[id]": bySessionParam,
  "sessions/[id]/state": bySessionParam,
  "sessions/[id]/tool-results/[toolCallId]": bySessionParam,
  "sessions/[id]/subagents/[subagentId]": bySessionParam,
  "sessions/[id]/subagents": bySessionParam,
  "sessions/[id]/usage": bySessionParam,
  "sessions/[id]/wakeups": bySessionParam,
  "sessions/messages/search": "filtered",
  "sessions/archive": (request, _params, method) => (method === "POST" ? archiveTargets(request) : {}),
  "sessions/import": (request) => importTargets(request),
  "sessions/rescan": "open",
  "sessions": "filtered",
  "sessions/search": "filtered",
  "skills/check": (request) => bodyTargets(request, { paths: ["cwd"] }),
  "skills/install": (request) => bodyTargets(request, { paths: ["cwd"] }),
  "skills": async (request, params, method) => skillsTargets(request, params, method),
  "skills/search": "open",
  "skills/update": (request) => bodyTargets(request, { paths: ["cwd"] }),
  "stt/[jobId]/audio": "open",
  "stt/[jobId]": "open",
  "stt": (request, _params, method) => (method === "GET" ? scopeTargets(new URL(request.url).searchParams.get("scope")) : {}),
  "transport-metrics": "open",
  "uploads/[id]": "open",
  "uploads": "open",
  "usage": "filtered",
  "web-auth/session": "open",
  "web-settings": "open",
  "windows-service": "open",
  "worktrees": async (request, params, method) => worktreesTargets(request, params, method),
  "worktrees/cleanup": (request) => worktreesCleanupTargets(request),
};

function methodOf(request: Request): string {
  return request.method === "HEAD" ? "GET" : request.method;
}

async function targetsHidden(view: LockView, targets: LockTargets): Promise<boolean> {
  for (const place of targets.workspaces ?? []) if (view.place(place)) return true;
  for (const target of targets.paths ?? []) if (view.path(target.hostId, target.path)) return true;
  for (const id of targets.sessions ?? []) {
    if (view.session(id)) return true;
    if (sessionKnown(id)) continue;
    try {
      await hostForSessionId(id);
    } catch {
      // Offline or unavailable host: the handler answers.
      continue;
    }
    if (view.session(id)) return true;
  }
  return false;
}

/** Runs before dispatch (server/app.ts), after the route params are known. Null when the request may proceed. */
export async function lockGate(key: string, request: Request, params: Record<string, string | string[]>): Promise<Response | null> {
  if (request.method === "OPTIONS") return null;
  const view = lockViewFor(requestOwner(request));
  if (!view) return null;
  const rule = LOCK_ROUTES[key];
  if (!rule || rule === "open" || rule === "filtered") return null;
  let targets: LockTargets;
  try {
    targets = await rule(request, params, methodOf(request));
  } catch {
    return null;
  }
  return (await targetsHidden(view, targets)) ? lockedResponse() : null;
}
