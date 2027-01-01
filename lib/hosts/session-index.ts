// Sessions and projects across hosts (spec "Routing", "Data flow"): this
// machine's lists (from its daemon) plus each linked host's, cached per host.
// No `next/*` or `@/` imports.
import { createHash } from "node:crypto";
import { comparableProjectPath } from "../comparable-path";
import { mergeProjects, type ProjectRegistryEntry } from "../project-registry";
import { isValidSessionId } from "../session-file-references-core";
import type { ManagedProject, SessionInfo } from "../types";
import { isLinkUp, type Host } from "./host";
import { HostOpError } from "./link-protocol";
import { getHost, listHosts, onHostHello } from "./hub";
import { LOCAL_HOST_ID } from "./registry";
import { loadPools, poolManagedProject, poolProjectBindings, poolProjectKey } from "./pools";
import { bumpSessionIndexGeneration, sessionIndexGeneration } from "./session-index-generation";

export { sessionIndexGeneration };

/** Same TTL as the daemon's own session-list cache. */
const LIST_TTL_MS = 30_000;

interface HostLists {
  sessions: SessionInfo[];
  fetchedAt: number;
  /** Bumped by invalidation: a load that started before it must not refresh `fetchedAt`. */
  generation: number;
  loading: { generation: number; promise: Promise<SessionInfo[]> } | null;
  /** Last registry the host returned, shown while it is unreachable. */
  projects: ProjectRegistryEntry[];
  /** The latest requested list in this invalidation generation succeeded; cached entries survive failures. */
  loaded: boolean;
}

declare global {
  var __ompHostLists: Map<string, HostLists> | undefined;
}

// globalThis, like the hub: survives a `bun --hot` re-evaluation.
function hostLists(hostId: string): HostLists {
  if (!globalThis.__ompHostLists) {
    globalThis.__ompHostLists = new Map();
    // A host that links again may have changed its sessions while away.
    onHostHello((id) => invalidateHostSessionList(id));
  }
  let lists = globalThis.__ompHostLists.get(hostId);
  if (!lists) {
    lists = { sessions: [], fetchedAt: 0, generation: 0, loading: null, projects: [], loaded: false };
    globalThis.__ompHostLists.set(hostId, lists);
  }
  return lists;
}

/** Host ids in sidebar order: this machine, then linked hosts by label, case-insensitive. */
function hostIds(): string[] {
  const remote = listHosts().sort((a, b) => a.label.toLowerCase().localeCompare(b.label.toLowerCase()) || a.id.localeCompare(b.id));
  return [LOCAL_HOST_ID, ...remote.map((host) => host.id)];
}

/** One host's sessions, cached for LIST_TTL_MS. An unreachable or failing host keeps its last list. */
export async function hostSessions(hostId: string, refresh = false): Promise<SessionInfo[]> {
  const lists = hostLists(hostId);
  if (!refresh && Date.now() - lists.fetchedAt < LIST_TTL_MS) return lists.sessions;
  const host = getHost(hostId);
  if (!host || !isLinkUp(host.status())) {
    lists.loaded = false;
    return lists.sessions;
  }
  if (lists.loading?.generation !== lists.generation) {
    const generation = lists.generation;
    const promise: Promise<SessionInfo[]> = host.sessionOps.listSessions().then((sessions) => {
      const tagged = sessions.map((session) => ({ ...session, hostId }));
      if (lists.generation === generation) {
        lists.loaded = true;
        lists.sessions = tagged;
        lists.fetchedAt = Date.now();
        bumpSessionIndexGeneration();
      }
      return tagged;
    }, () => {
      if (lists.generation === generation) lists.loaded = false;
      return lists.sessions;
    }).finally(() => {
      if (lists.loading?.promise === promise) lists.loading = null;
    });
    lists.loading = { generation, promise };
  }
  return lists.loading!.promise;
}

/** Throws when this machine has not told us of any session or project yet, e.g. while its daemon reconnects after a
 * restart of this server. An empty answer would read as "there are none": the browser would drop what it cached. */
export function assertLocalListKnown(): void {
  const lists = hostLists(LOCAL_HOST_ID);
  if (lists.loaded || lists.sessions.length > 0 || lists.projects.length > 0) return;
  throw new HostOpError(503, "host_sessions_unavailable", "This machine's sessions are not available yet");
}

/** Every host's sessions, each with its `hostId`. An id on several hosts is
 * listed once: under this machine if it is here, else under the first host by label. */
export async function listSessionsAllHosts(): Promise<SessionInfo[]> {
  const bindings = poolProjectBindings(loadPools());
  const lists = await Promise.all(hostIds().map((id) => hostSessions(id)));
  const merged: SessionInfo[] = [];
  const seen = new Set<string>();
  for (const sessions of lists) {
    for (const session of sessions) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      const binding = bindings.get(session.hostId!)?.get(comparableProjectPath(session.projectRoot ?? session.cwd));
      merged.push(binding ? {
        ...session, poolId: binding.pool.id, projectId: binding.project.id,
        projectKey: poolProjectKey(binding.pool.id, binding.project.id),
      } : session);
    }
  }
  return merged;
}

/**
 * One session's cached `SessionInfo`, with its pool binding applied as in `listSessionsAllHosts`, or null when no
 * host's cached list holds it. Synchronous: callers on hot paths (notifications, lock) never await a list.
 */
export function cachedSessionInfo(id: string): SessionInfo | null {
  if (!id) return null;
  for (const hostId of hostIds()) {
    const session = hostLists(hostId).sessions.find((entry) => entry.id === id);
    if (!session) continue;
    const binding = poolProjectBindings(loadPools()).get(hostId)?.get(comparableProjectPath(session.projectRoot ?? session.cwd));
    return binding ? {
      ...session, poolId: binding.pool.id, projectId: binding.project.id,
      projectKey: poolProjectKey(binding.pool.id, binding.project.id),
    } : session;
  }
  return null;
}

interface PoolBinding {
  poolId: string;
  projectId: string;
  projectKey: string;
}

function poolBindings(): Map<string, Map<string, PoolBinding>> | undefined {
  try {
    const bindings = poolProjectBindings(loadPools());
    const mapped = new Map<string, Map<string, PoolBinding>>();
    for (const [hostId, roots] of bindings) {
      const hostMap = new Map<string, PoolBinding>();
      for (const [root, binding] of roots) {
        hostMap.set(root, { poolId: binding.pool.id, projectId: binding.project.id, projectKey: poolProjectKey(binding.pool.id, binding.project.id) });
      }
      mapped.set(hostId, hostMap);
    }
    return mapped;
  } catch {
    return undefined;
  }
}

/** Every host's cached session list in sidebar order, deduplicated by id and with pool bindings applied
 * (the rows `listSessionsAllHosts` serves), without waiting for a list. Synchronous. */
export function cachedSessionsAllHosts(): SessionInfo[] {
  const bindings = poolBindings();
  const merged: SessionInfo[] = [];
  const seen = new Set<string>();
  for (const hostId of hostIds()) {
    const sessions = globalThis.__ompHostLists?.get(hostId)?.sessions ?? [];
    for (const session of sessions) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      const binding = bindings?.get(session.hostId ?? hostId)?.get(comparableProjectPath(session.projectRoot ?? session.cwd));
      merged.push(binding ? { ...session, ...binding } : session);
    }
  }
  return merged;
}

export interface CachedProjectPath {
  hostId: string;
  path: string;
  poolId?: string;
  projectId?: string;
  projectKey?: string;
}

/** Every host's cached project registry paths (hidden entries included), with pool bindings applied. Synchronous. */
export function cachedProjectPaths(): CachedProjectPath[] {
  const bindings = poolBindings();
  const out: CachedProjectPath[] = [];
  for (const hostId of hostIds()) {
    const projects = globalThis.__ompHostLists?.get(hostId)?.projects ?? [];
    for (const project of projects) {
      const binding = bindings?.get(hostId)?.get(comparableProjectPath(project.path));
      out.push(binding ? { hostId, path: project.path, ...binding } : { hostId, path: project.path });
    }
  }
  return out;
}

/** Search each host in sidebar order. One host settles before the next starts,
 * so cancelling the consumer starts no later host work. */
export async function* searchSessionsAllHosts(query: string): AsyncGenerator<Record<string, number>> {
  const seen = new Set<string>();
  for (const hostId of hostIds()) {
    const lists = hostLists(hostId);
    const ownershipKnown = lists.loaded || lists.sessions.length > 0;
    const owned = new Set<string>();
    for (const session of lists.sessions) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      owned.add(session.id);
    }

    const scores: Record<string, number> = {};
    const host = getHost(hostId);
    if (host && isLinkUp(host.status())) {
      try {
        const result = await host.sessionOps.searchSessions(query);
        if (result.ok) {
          for (const [id, score] of Object.entries(result.value)) {
            if (owned.has(id) || (!ownershipKnown && !seen.has(id))) {
              seen.add(id);
              scores[id] = score;
            }
          }
        }
      } catch {
        // An offline, old or failing host contributes no transcript scores.
      }
    }
    yield scores;
  }
}

async function hostWithSession(id: string, refresh: boolean): Promise<Host | null> {
  const ids = hostIds();
  const lists = await Promise.all(ids.map((hostId) => hostSessions(hostId, refresh)));
  const index = lists.findIndex((sessions) => sessions.some((session) => session.id === id));
  return index === -1 ? null : getHost(ids[index]);
}

/** The host holding a session: this machine first, then linked hosts; refresh all lists once on a miss.
 * A negative result is authoritative only when every registered host has a successful current list.
 * Unless `fresh`, a session in any cached list, expired or invalidated, is answered at once and refreshes nothing:
 * only absence needs a current list, and a positive that went stale ends as the daemon's own 404. An online host
 * that comes first and has no list yet sends the lookup down the waiting path: the session may be its own, and
 * merely copied to a host that lists it. */
export async function hostForSessionId(id: string, { fresh = false }: { fresh?: boolean } = {}): Promise<Host | null> {
  // Host lists only hold valid ids: a malformed one never costs a round trip.
  if (!isValidSessionId(id)) return null;
  if (!fresh) {
    const cached = cachedHostForSessionId(id);
    if (cached) return cached;
  }
  // shortcut: every miss re-asks each linked host; throttle per host if polling for gone sessions shows up.
  const host = (await hostWithSession(id, false)) ?? (await hostWithSession(id, true));
  if (host) return host;
  for (const hostId of hostIds()) {
    const candidate = getHost(hostId);
    if (!candidate || !isLinkUp(candidate.status())) throw new HostOpError(503, "host_offline", `${candidate?.label ?? "A host"} is offline`);
    if (!hostLists(hostId).loaded) throw new HostOpError(503, "host_sessions_unavailable", `${candidate.label}'s sessions are unavailable`);
  }
  return null;
}

/** The first host in sidebar order whose cached list holds `id`, with no list awaited. Null when none does, when that
 * host is offline (the session may by now be on this machine too), and when an online host that comes first has no
 * list to its name yet (never answered, or nothing kept from a failure): where the session is, is still unknown. */
function cachedHostForSessionId(id: string): Host | null {
  for (const hostId of hostIds()) {
    const lists = hostLists(hostId);
    const host = getHost(hostId);
    const online = host !== null && isLinkUp(host.status());
    if (online && !lists.loaded && lists.sessions.length === 0) return null;
    if (lists.sessions.some((session) => session.id === id)) return online ? host : null;
  }
  return null;
}

/** Where a session's file is and which cwd to start it in, on `host`; null when the host has no such session. */
export async function sessionSpawnTarget(
  id: string,
  host: Host,
): Promise<{ sessionFile: string; cwd: string; recordedCwd: string | undefined } | null> {
  // The host's own list entry carries its file path and recorded cwd; the
  // host resolves a missing cwd on its machine when it spawns.
  const target = (info: SessionInfo) => ({ sessionFile: info.path, cwd: info.cwd, recordedCwd: info.cwd });
  const find = async (refresh: boolean) => (await hostSessions(host.id, refresh)).find((session) => session.id === id);
  // A cached entry spawns only once the host has confirmed its file: omp silently starts a NEW session for a
  // missing one. A file that is gone gets today's full refresh, whose entry is used only when it names another file.
  const cached = hostLists(host.id).sessions.find((session) => session.id === id);
  if (cached) {
    let exists: boolean | undefined;
    try {
      exists = await host.sessionFileExists(cached.path);
    } catch (error) {
      // A daemon too old for the op answers 501: it gets today's path, unchecked like before.
      if (!(error instanceof HostOpError && error.status === 501)) throw error;
    }
    if (exists === true) return target(cached);
    if (exists === false) {
      const refreshed = await find(true);
      return refreshed && refreshed.path !== cached.path ? target(refreshed) : null;
    }
  }
  const info = (await find(false)) ?? (await find(true));
  return info ? target(info) : null;
}

/** Drop one host's cached session list; it is kept as the fallback while the host is unreachable. */
export function invalidateHostSessionList(hostId: string): void {
  const lists = globalThis.__ompHostLists?.get(hostId);
  if (!lists) return;
  lists.fetchedAt = 0;
  lists.generation += 1;
  lists.loaded = false;
  bumpSessionIndexGeneration();
}

/** This machine's session files changed outside any host op (a terminal omp, an import, an archive restore): its daemon and main drop their lists. */
export function invalidateLocalSessionLists(sessionFile?: string): void {
  getHost(LOCAL_HOST_ID).invalidateSessionLists(sessionFile);
  invalidateHostSessionList(LOCAL_HOST_ID);
}

async function refreshProjectRegistry(id: string, lists: HostLists): Promise<void> {
  const host = getHost(id);
  if (!host || !isLinkUp(host.status())) return;
  try {
    lists.projects = await host.sessionOps.listProjects();
    bumpSessionIndexGeneration();
  } catch {
    // Keep the last registry.
  }
}

/** Each host's projects (its registry plus session-discovered ones), this machine first, tagged with `hostId`. */
export async function listProjectsAllHosts(): Promise<ManagedProject[]> {
  const pools = loadPools();
  const bindings = poolProjectBindings(pools);
  const perHost = await Promise.all(hostIds().map(async (id) => {
    const lists = hostLists(id);
    const generation = lists.generation;
    const discovery = hostSessions(id);
    await refreshProjectRegistry(id, lists);
    // An invalidation during the registry read can leave the old RPC blocked
    // even after its replacement has populated the cache.
    if (generation === lists.generation) await discovery;
    // A forced refresh can replace the list without changing its generation.
    const sessions = generation === lists.generation ? lists.sessions : await hostSessions(id);
    const discovered = sessions.map((session) => session.projectRoot ?? session.cwd).filter(Boolean);
    // Only this machine's paths resolve here; another host's are never resolved on this machine.
    return mergeProjects({ version: 1, projects: lists.projects }, discovered, id === LOCAL_HOST_ID ? undefined : (path) => path).map((project) => ({ ...project, hostId: id }));
  }));
  const standalone = perHost.flat().filter((project) =>
    !bindings.get(project.hostId!)?.has(comparableProjectPath(project.path)),
  );
  const logical = pools.flatMap((pool) => pool.projects.filter((project) => !project.hidden).map((project) => poolManagedProject(pool, project)));
  return [...standalone, ...logical];
}

/** An image from the first online host whose bytes hash to `hash`. */
export async function fetchMediaFromHosts(hash: string): Promise<Uint8Array | null> {
  const online = listHosts().filter((host) => isLinkUp(host.status));
  try {
    return await Promise.any(online.map(async ({ id }) => {
      const result = await getHost(id)?.sessionOps.readMedia(hash);
      if (!result?.ok || createHash("sha256").update(result.value).digest("hex") !== hash) throw new Error("Not this image");
      return result.value;
    }));
  } catch {
    return null;
  }
}
