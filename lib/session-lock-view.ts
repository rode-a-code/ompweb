import { comparableProjectPath } from "./comparable-path";
import { cachedProjectPaths, cachedSessionsAllHosts, sessionIndexGeneration, type CachedProjectPath } from "./hosts/session-index";
import { loadPools, poolProjectKey, type HostPool } from "./hosts/pools";
import { LOCAL_HOST_ID } from "./hosts/registry";
import { foldedHostProjectKey } from "./project-ordering";
import { getLiveRpcSessionIds, getRpcSession, getRpcSessionKeys, getRunningRpcSessions } from "./rpc-manager";
import { autoLockMinutes, isOwnerUnlocked, lockConfigured, lockMarks, unlockRemainingMs } from "./session-lock";
import { SESSION_LOCKED_CODE, type LockStatus, type LockSummary } from "./session-lock-types";
import type { SessionInfo } from "./types";
import { workspaceMarkKeys, type MarkedPlace } from "./workspace-mark";

// Who is protected by the session lock, from the state file and the cached
// session/project lists and live wrappers (docs/specs/2027-01-01-session-lock-design.md).
// All synchronous; the index below is cached per marks object and cached-list
// generation, so checking hundreds of rows or every live frame scans nothing.

export interface LockView {
  session(id: string): boolean;
  place(place: MarkedPlace & { id?: string }): boolean;
  path(hostId: string | undefined, path: string): boolean;
}

interface KnownRoot {
  root: string;
  protected: boolean;
}

interface LockIndex {
  /** Cached list sessions by id; `workspaceProtected` is only the workspace marks of that session's place. */
  sessions: Map<string, { workspaceProtected: boolean }>;
  /** Known workspace roots and session cwds per host, longest first. */
  rootsByHost: Map<string, KnownRoot[]>;
  /** All mark keys of each pool project (its logical key and its clones' folder keys). */
  poolKeys: Map<string, string[]>;
}

type Marks = { sessions: ReadonlySet<string>; workspaces: ReadonlySet<string> };

interface IndexCache {
  sessionsSet: ReadonlySet<string>;
  workspacesSet: ReadonlySet<string>;
  generation: number;
  index: LockIndex;
}

declare global {
  var __ompSessionLockViewIndex: IndexCache | undefined;
}

function hostKey(hostId: string | undefined): string {
  return hostId === undefined || hostId === "" ? LOCAL_HOST_ID : hostId;
}

function markHost(hostId: string | undefined): string | undefined {
  return hostKey(hostId) === LOCAL_HOST_ID ? undefined : hostId;
}

function keysMarked(keys: Iterable<string>, marks: Marks): boolean {
  for (const key of keys) if (marks.workspaces.has(key)) return true;
  return false;
}

function addRoot(rootsByHost: Map<string, Map<string, KnownRoot>>, hostId: string | undefined, root: string | undefined, protectedByWorkspace: boolean): void {
  if (!root) return;
  const key = comparableProjectPath(root);
  if (!key) return;
  const host = hostKey(hostId);
  let roots = rootsByHost.get(host);
  if (!roots) rootsByHost.set(host, roots = new Map());
  const existing = roots.get(key);
  if (existing) existing.protected ||= protectedByWorkspace;
  else roots.set(key, { root: key, protected: protectedByWorkspace });
}

function poolPlaceKeys(place: MarkedPlace, poolKeys: Map<string, string[]>): string[] {
  const keys = [...workspaceMarkKeys(place)];
  if (place.poolId && place.projectId) keys.push(...(poolKeys.get(`${place.poolId}\0${place.projectId}`) ?? []));
  return keys;
}

function buildIndex(marks: Marks): LockIndex {
  let pools: HostPool[] = [];
  try {
    pools = loadPools();
  } catch {
    // An unreadable pool registry contributes no pool projects; cached sessions still apply folder keys.
  }
  const rootsByHost = new Map<string, Map<string, KnownRoot>>();
  const poolKeys = new Map<string, string[]>();
  const index: LockIndex = { sessions: new Map(), rootsByHost: new Map(), poolKeys };

  for (const pool of pools) {
    for (const project of pool.projects) {
      const logical = poolProjectKey(pool.id, project.id);
      const keys = [logical];
      for (const [hostId, clonePath] of Object.entries(project.clonePaths)) {
        const folderKey = foldedHostProjectKey(markHost(hostId), clonePath);
        if (!keys.includes(folderKey)) keys.push(folderKey);
        const protectedByWorkspace = marks.workspaces.has(logical) || marks.workspaces.has(folderKey);
        addRoot(rootsByHost, hostId, clonePath, protectedByWorkspace);
      }
      poolKeys.set(`${pool.id}\0${project.id}`, keys);
    }
  }

  let sessions: SessionInfo[] = [];
  try {
    sessions = cachedSessionsAllHosts();
  } catch {
    // No cached list yet: nothing to index here.
  }
  for (const session of sessions) {
    const workspaceKeys = workspaceMarkKeys(session);
    const workspaceProtected = keysMarked(workspaceKeys, marks);
    index.sessions.set(session.id, { workspaceProtected });
    const hostId = session.hostId;
    const root = session.projectRoot ?? session.cwd;
    addRoot(rootsByHost, hostId, root, workspaceProtected);
    if (session.cwd && (!root || comparableProjectPath(session.cwd) !== comparableProjectPath(root))) {
      addRoot(rootsByHost, hostId, session.cwd, workspaceProtected);
    }
  }

  let projects: CachedProjectPath[] = [];
  try {
    projects = cachedProjectPaths();
  } catch {
    // Keep the roots gathered so far.
  }
  for (const project of projects) {
    const place: MarkedPlace = project.poolId
      ? { hostId: project.hostId, path: project.path, poolId: project.poolId, projectId: project.projectId, projectKey: project.projectKey }
      : { hostId: project.hostId, path: project.path };
    const protectedByWorkspace = keysMarked(poolPlaceKeys(place, poolKeys), marks);
    addRoot(rootsByHost, project.hostId, project.path, protectedByWorkspace);
  }

  for (const [host, roots] of rootsByHost) {
    index.rootsByHost.set(host, [...roots.values()].sort((a, b) => b.root.length - a.root.length));
  }
  return index;
}

function indexFor(marks: Marks): LockIndex {
  const generation = sessionIndexGeneration();
  const cache = globalThis.__ompSessionLockViewIndex;
  if (cache && cache.sessionsSet === marks.sessions && cache.workspacesSet === marks.workspaces && cache.generation === generation) {
    return cache.index;
  }
  const index = buildIndex(marks);
  globalThis.__ompSessionLockViewIndex = { sessionsSet: marks.sessions, workspacesSet: marks.workspaces, generation, index };
  return index;
}

function placeProtected(place: MarkedPlace, marks: Marks, index: LockIndex): boolean {
  return keysMarked(poolPlaceKeys(place, index.poolKeys), marks);
}

function sessionProtected(marks: Marks, id: string): boolean {
  if (marks.sessions.size === 0 && marks.workspaces.size === 0) return false;
  const live = getRpcSession(id);
  if (marks.sessions.size > 0) {
    if (marks.sessions.has(id)) return true;
    if (live) {
      for (const key of getRpcSessionKeys(id)) if (marks.sessions.has(key)) return true;
    }
  }
  if (marks.workspaces.size === 0) return false;
  const index = indexFor(marks);
  const entry = index.sessions.get(id);
  if (entry) return entry.workspaceProtected;
  if (live) {
    if (placeProtected(live.workspacePlace, marks, index)) return true;
    // Wrappers resolve their place from host+cwd at spawn/adoption (pools, then worktree root); a minimal place still
    // resolves through the index's known roots and marks, without touching disk.
    return pathProtected(marks, live.host.id, live.cwd);
  }
  return false;
}

function rootCovers(root: string, path: string): boolean {
  if (path === root) return true;
  if (path.startsWith(`${root}/`)) return true;
  const worktrees = `${root}-worktrees`;
  if (path === worktrees || path.startsWith(`${worktrees}/`)) return true;
  const slash = root.lastIndexOf("/");
  const dir = slash > 0 ? root.slice(0, slash) : "";
  const base = root.slice(slash + 1);
  const poolWorktrees = `${dir}/.${base}_worktrees`;
  return path === poolWorktrees || path.startsWith(`${poolWorktrees}/`);
}

function* workspacePathCandidates(key: string): Generator<string> {
  let current = key;
  while (current) {
    yield current;
    const poolDir = /\.([^/]+)_worktrees$/.exec(current);
    if (poolDir) {
      const slash = current.lastIndexOf("/");
      if (slash >= 0) {
        const parent = current.slice(0, slash);
        yield parent ? `${parent}/${poolDir[1]}` : `/${poolDir[1]}`;
      }
    } else if (current.endsWith("-worktrees")) {
      const root = current.slice(0, -"-worktrees".length);
      if (root) yield root;
    }
    const slash = current.lastIndexOf("/");
    if (slash <= 0) break;
    current = current.slice(0, slash);
  }
}

function pathProtected(marks: Marks, hostId: string | undefined, path: string): boolean {
  if (marks.workspaces.size === 0) return false;
  const key = comparableProjectPath(path);
  if (!key) return false;
  const index = indexFor(marks);
  const roots = index.rootsByHost.get(hostKey(hostId));
  if (roots) {
    for (const root of roots) if (rootCovers(root.root, key)) return root.protected;
  }
  const host = markHost(hostId);
  for (const candidate of workspacePathCandidates(key)) {
    if (marks.workspaces.has(foldedHostProjectKey(host, candidate))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------- exports

export function protectsSession(id: string): boolean {
  if (!lockConfigured()) return false;
  return sessionProtected(lockMarks(), id);
}

export function protectsPlace(place: MarkedPlace): boolean {
  if (!lockConfigured()) return false;
  const marks = lockMarks();
  if (marks.workspaces.size === 0) return false;
  return placeProtected(place, marks, indexFor(marks));
}

export function protectsPath(hostId: string | undefined, path: string): boolean {
  if (!lockConfigured()) return false;
  const marks = lockMarks();
  if (marks.workspaces.size === 0) return false;
  return pathProtected(marks, hostId, path);
}

/** Whether cached lists or a live wrapper know this session id (for the gate's lookup on an unknown id). */
export function sessionKnown(id: string): boolean {
  const index = indexFor(lockMarks());
  return index.sessions.has(id) || getRpcSession(id) !== undefined;
}

export function lockViewFor(owner: string | undefined): LockView | null {
  if (!lockConfigured()) return null;
  const marks = lockMarks();
  if (marks.sessions.size === 0 && marks.workspaces.size === 0) return null;
  if (isOwnerUnlocked(owner)) return null;
  const view: LockView = {
    session: (id) => sessionProtected(marks, id),
    place: (place) => (place.id !== undefined && sessionProtected(marks, place.id)) || placeProtected(place, marks, indexFor(marks)),
    path: (hostId, path) => pathProtected(marks, hostId, path),
  };
  return view;
}

function protectedIds(marks: Marks): string[] {
  const ids = new Set<string>(marks.sessions);
  if (marks.workspaces.size > 0) {
    const index = indexFor(marks);
    for (const [id, entry] of index.sessions) if (entry.workspaceProtected) ids.add(id);
    for (const id of getLiveRpcSessionIds()) if (sessionProtected(marks, id)) ids.add(id);
    for (const session of getRunningRpcSessions()) {
      if (sessionProtected(marks, session.id) || placeProtected(session, marks, index)) ids.add(session.id);
    }
  }
  return [...ids].sort();
}

export function lockSummaryFor(owner: string | undefined): LockSummary {
  const configured = lockConfigured();
  const unlocked = isOwnerUnlocked(owner);
  const minutes = autoLockMinutes();
  if (!configured) {
    // Without a PIN nothing is hidden, whatever marks the file holds.
    return { configured: false, unlocked: true, autoLockMinutes: minutes, ids: [], sessions: [], workspaces: [] };
  }
  const marks = lockMarks();
  return {
    configured,
    unlocked,
    autoLockMinutes: minutes,
    ids: protectedIds(marks),
    sessions: unlocked ? [...marks.sessions].sort() : [],
    workspaces: unlocked ? [...marks.workspaces].sort() : [],
  };
}

export function lockStatusFor(owner: string | undefined): LockStatus {
  const summary = lockSummaryFor(owner);
  let working = 0;
  let waiting = 0;
  if (summary.configured) {
    const marks = lockMarks();
    const index = marks.workspaces.size > 0 ? indexFor(marks) : null;
    for (const session of getRunningRpcSessions()) {
      if (!(sessionProtected(marks, session.id) || (index !== null && placeProtected(session, marks, index)))) continue;
      working += 1;
      if (session.awaitingInput) waiting += 1;
    }
  }
  return {
    ...summary,
    remainingMs: unlockRemainingMs(owner),
    working,
    waiting,
  };
}

/** Pools without the projects `view` hides. */
export function withoutHiddenProjects(pools: HostPool[], view: LockView | null): HostPool[] {
  if (!view) return pools;
  return pools.map((pool) => ({
    ...pool,
    projects: pool.projects.filter((project) => !view.place({ poolId: pool.id, projectId: project.id })),
  }));
}

export const SESSION_LOCKED_MESSAGE = "This is hidden while the lock is on";

export function lockedResponse(): Response {
  return Response.json(
    { error: SESSION_LOCKED_MESSAGE, code: SESSION_LOCKED_CODE },
    { status: 423, headers: { "Cache-Control": "no-store" } },
  );
}
