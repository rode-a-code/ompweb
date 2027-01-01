import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, win32 } from "node:path";
import { comparableProjectPath } from "../comparable-path";
import { cloneDirectoryName } from "../git-clone";
import { foldedHostProjectKey } from "../project-ordering";
import { loadNotificationLevels, setWorkspaceNotificationLevel } from "../notification-level-registry";
import { getAgentDir } from "../omp/paths";
import { isReservedLaunchArg, type ProjectRegistryEntry } from "../project-registry";
import { lockMarks, setWorkspaceProtected } from "../session-lock";
import { isRecord } from "../type-guards";
import type { ManagedProject } from "../types";
import type { MarkedPlace } from "../workspace-mark";
import type { HostStatus } from "./host";
import type { CapacitySnapshot } from "./hub";
import { bumpSessionIndexGeneration } from "./session-index-generation";

export interface PoolHostSnapshot {
  status: HostStatus;
  linkProtocol: number;
  /** False for a cluster member that is not on the master's configuration (`isHostConfigCurrent`); it is never chosen. */
  configCurrent: boolean;
  capacity: CapacitySnapshot | null;
}

export interface PoolMember {
  hostId: string;
  projectsRoot: string;
  provisioned: boolean;
  draining: boolean;
}

export interface PoolProject extends Omit<ProjectRegistryEntry, "path"> {
  id: string;
  name: string;
  origin: string;
  defaultRef?: string;
  clonePaths: Record<string, string>;
}

export interface HostPool {
  id: string;
  label: string;
  enabled: boolean;
  members: PoolMember[];
  projects: PoolProject[];
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const GiB = 1024 ** 3;
const safeId = (value: unknown): value is string => typeof value === "string" && SAFE_ID.test(value);
const nonnegative = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
/** Member paths belong to the worker, not this server: a drive or UNC path is Windows, anything else POSIX. */
export function pathApi(path: string): typeof posix { return win32.isAbsolute(path) && !posix.isAbsolute(path) ? win32 : posix; }
const absoluteRoot = (value: unknown): value is string => typeof value === "string" && !value.includes("\0")
  && pathApi(value).isAbsolute(value) && pathApi(value).resolve(value) === value && pathApi(value).dirname(value) !== value;

export function isValidPoolOrigin(value: unknown): value is string {
  if (typeof value !== "string" || value !== value.trim() || !cloneDirectoryName(value)) return false;
  if (!value.startsWith("https://")) return true;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

function validLaunchConfig(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return (value.profile === undefined || (typeof value.profile === "string" && value.profile.trim().length > 0 && !value.profile.trim().startsWith("-")))
    && (value.advisor === undefined || typeof value.advisor === "boolean")
    && (value.extraArgs === undefined || (Array.isArray(value.extraArgs) && value.extraArgs.length <= 32
      && value.extraArgs.every((arg) => typeof arg === "string" && arg.length > 0 && arg.length <= 256 && !isReservedLaunchArg(arg))));
}

export function validatePools(value: unknown): asserts value is HostPool[] {
  if (!Array.isArray(value)) throw new Error("Invalid pools list");
  const poolIds = new Set<string>();
  for (const pool of value) {
    if (!isRecord(pool) || !safeId(pool.id) || poolIds.has(pool.id)
      || typeof pool.label !== "string" || !pool.label.trim() || typeof pool.enabled !== "boolean"
      || !Array.isArray(pool.members) || !Array.isArray(pool.projects)) throw new Error("Invalid pool configuration");
    poolIds.add(pool.id);
    const memberIds = new Set<string>();
    for (const member of pool.members) {
      if (!isRecord(member) || !safeId(member.hostId) || memberIds.has(member.hostId)
        || !absoluteRoot(member.projectsRoot) || typeof member.provisioned !== "boolean" || typeof member.draining !== "boolean") {
        throw new Error("Invalid pool member configuration");
      }
      memberIds.add(member.hostId);
    }
    const projectIds = new Set<string>();
    for (const project of pool.projects) {
      if (!isRecord(project) || !safeId(project.id) || projectIds.has(project.id)
        || typeof project.name !== "string" || !project.name.trim() || !isValidPoolOrigin(project.origin)
        || !(project.defaultRef === undefined || typeof project.defaultRef === "string") || !isRecord(project.clonePaths)
        || typeof project.addedAt !== "string" || typeof project.hidden !== "boolean"
        || !(project.alias === undefined || typeof project.alias === "string")
        || !(project.sortOrder === undefined || (typeof project.sortOrder === "number" && Number.isFinite(project.sortOrder)))
        || !(project.pinOrder === undefined || (typeof project.pinOrder === "number" && Number.isFinite(project.pinOrder)))
        || !validLaunchConfig(project.launchConfig)) throw new Error("Invalid pool project configuration");
      projectIds.add(project.id);
      for (const [hostId, clonePath] of Object.entries(project.clonePaths)) {
        if (!safeId(hostId) || !absoluteRoot(clonePath)) throw new Error("Invalid pool project clone path");
      }
    }
  }
  poolProjectBindings(value);
}

/** Missing configuration means no pools; damaged configuration never means a local default. */
export function loadPools(): HostPool[] {
  let text: string;
  try {
    text = readFileSync(join(getAgentDir(), "omp-web", "pools.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Invalid pool registry JSON");
  }
  if (!isRecord(parsed) || parsed.version !== 1) throw new Error("Unsupported pool registry version");
  validatePools(parsed.pools);
  return parsed.pools;
}

export function savePools(pools: HostPool[]): void {
  validatePools(pools);
  let before: HostPool[] = [];
  try {
    before = loadPools();
  } catch {
    // A damaged previous registry leaves nothing to carry over.
  }
  const file = join(getAgentDir(), "omp-web", "pools.json");
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify({ version: 1, pools }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true });
  }
  bumpSessionIndexGeneration();
  carryUnboundPoolMarks(before, pools);
}

interface PoolBindingRef {
  poolId: string;
  projectId: string;
  folderKey: string;
}

function poolBindingRefs(pools: readonly HostPool[]): Map<string, PoolBindingRef> {
  const refs = new Map<string, PoolBindingRef>();
  for (const pool of pools) for (const project of pool.projects) {
    for (const [hostId, clonePath] of Object.entries(project.clonePaths)) {
      const folderKey = foldedHostProjectKey(hostId === "local" ? undefined : hostId, clonePath);
      refs.set(`${pool.id}\0${project.id}\0${folderKey}`, {
        poolId: pool.id, projectId: project.id, folderKey,
      });
    }
  }
  return refs;
}

/** Removing a cluster member, a pool or a pool project unbinds clone folders: the workspace keeps its protection
 *  mark and notification level under the folder key instead of the pool key. The pool key stays while the project
 *  still exists; when the project is gone it is dropped after its clones inherited it. */
function carryUnboundPoolMarks(before: readonly HostPool[], after: readonly HostPool[]): void {
  const beforeBindings = poolBindingRefs(before);
  const afterBindings = poolBindingRefs(after);
  const unbound: PoolBindingRef[] = [];
  for (const [id, ref] of beforeBindings) if (!afterBindings.has(id)) unbound.push(ref);
  const afterProjects = new Set<string>();
  for (const pool of after) for (const project of pool.projects) afterProjects.add(`${pool.id}\0${project.id}`);
  const removedProjects: string[] = [];
  for (const pool of before) for (const project of pool.projects) {
    const id = `${pool.id}\0${project.id}`;
    if (!afterProjects.has(id)) removedProjects.push(id);
  }
  if (unbound.length === 0 && removedProjects.length === 0) return;

  try {
    const marks = lockMarks();
    if (marks.workspaces.size > 0) {
      for (const ref of unbound) {
        const poolKey = poolProjectKey(ref.poolId, ref.projectId);
        if (marks.workspaces.has(poolKey) && !marks.workspaces.has(ref.folderKey)) setWorkspaceProtected([ref.folderKey], true);
      }
      for (const id of removedProjects) {
        const [poolId, projectId] = id.split("\0");
        const poolKey = poolProjectKey(poolId, projectId);
        if (marks.workspaces.has(poolKey)) setWorkspaceProtected([poolKey], false);
      }
    }
  } catch (error) {
    console.warn(`[omp-web] pool lock marks were not carried over to their clone folders: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const levels = loadNotificationLevels().workspaces;
    for (const ref of unbound) {
      const level = levels[poolProjectKey(ref.poolId, ref.projectId)];
      if (level && levels[ref.folderKey] !== level) setWorkspaceNotificationLevel([ref.folderKey], level);
    }
    for (const id of removedProjects) {
      const [poolId, projectId] = id.split("\0");
      const poolKey = poolProjectKey(poolId, projectId);
      if (levels[poolKey]) setWorkspaceNotificationLevel([poolKey], null);
    }
  } catch (error) {
    console.warn(`[omp-web] workspace notification levels were not carried over to their clone folders: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Domain-separated from physical path keys; pool/project IDs cannot contain colons. */
export function poolProjectKey(poolId: string, projectId: string): string {
  return `pool:${poolId}:${projectId}`;
}

/** The workspace of a live session known only by its host and cwd (a resumed or adopted wrapper after a restart):
 *  its pool project binding (clone or clone worktree), else the root of a `-worktrees` / `.<clone>_worktrees` folder,
 *  else the cwd itself. No disk scan beyond the pool registry. */
export function resolveWorkspacePlace(hostId: string | undefined, cwd: string): MarkedPlace {
  let bindings: Map<string, Map<string, { pool: HostPool; project: PoolProject }>> | undefined;
  try {
    bindings = poolProjectBindings(loadPools());
  } catch {
    bindings = undefined;
  }
  const host = hostId === undefined || hostId === "" ? "local" : hostId;
  const bindingAt = (path: string) => bindings?.get(host)?.get(comparableProjectPath(path));
  const placed = (root: string, binding: { pool: HostPool; project: PoolProject } | undefined): MarkedPlace => binding
    ? {
      hostId, cwd, projectRoot: root,
      projectKey: poolProjectKey(binding.pool.id, binding.project.id), poolId: binding.pool.id, projectId: binding.project.id,
    }
    : { hostId, cwd, ...(comparableProjectPath(root) !== comparableProjectPath(cwd) ? { projectRoot: root } : {}) };
  const direct = bindingAt(cwd);
  if (direct) return placed(cwd, direct);
  const root = worktreeWorkspaceRoot(cwd);
  if (root) return placed(root, bindingAt(root));
  return placed(cwd, undefined);
}

function worktreeWorkspaceRoot(cwd: string): string | null {
  const normalized = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const pool = /^(.*?)\/(\.[^/]+)_worktrees(?:\/|$)/.exec(normalized);
  if (pool) {
    const parent = pool[1];
    const base = pool[2].slice(1);
    return parent ? `${parent}/${base}` : `/${base}`;
  }
  const local = /^(.*?\/[^/]+)-worktrees(?:\/|$)/.exec(normalized);
  if (local) return local[1];
  return null;
}

/** Retained bindings, not current membership, determine an existing session's identity. */
export function poolProjectBindings(pools: readonly HostPool[]): Map<string, Map<string, { pool: HostPool; project: PoolProject }>> {
  const bindings = new Map<string, Map<string, { pool: HostPool; project: PoolProject }>>();
  for (const pool of pools) for (const project of pool.projects) {
    for (const [hostId, root] of Object.entries(project.clonePaths)) {
      let roots = bindings.get(hostId);
      if (!roots) bindings.set(hostId, roots = new Map());
      const key = comparableProjectPath(root);
      if (roots.has(key)) throw new Error("Ambiguous pool project clone binding");
      roots.set(key, { pool, project });
    }
  }
  return bindings;
}

/** The representative is diagnostic, never proof that a checkout has been prepared. */
export function poolManagedProject(pool: HostPool, project: PoolProject): ManagedProject {
  const [hostId, path] = Object.entries(project.clonePaths)[0] ?? [];
  return {
    poolId: pool.id, projectId: project.id, projectKey: poolProjectKey(pool.id, project.id),
    path: path ?? "", hostId, name: project.name, origin: project.origin, defaultRef: project.defaultRef,
    addedAt: project.addedAt, alias: project.alias, sortOrder: project.sortOrder,
    pinOrder: project.pinOrder, launchConfig: project.launchConfig,
  };
}

/** Only explicit, ready members compete; this does not collect or refresh trusted hub snapshots. */
export function selectPoolHost(
  pool: HostPool,
  snapshots: ReadonlyMap<string, PoolHostSnapshot>,
  pending: ReadonlyMap<string, number>,
  now: number,
): string | null {
  if (!pool.enabled || !Number.isFinite(now)) return null;
  let bestId: string | null = null;
  let bestRank = Infinity;
  let bestMemory = -1;
  for (const member of pool.members) {
    if (!member.provisioned || member.draining) continue;
    const report = snapshots.get(member.hostId);
    if (!report || report.status !== "online" || !report.capacity || !report.configCurrent) continue;
    const { sample, receivedAt } = report.capacity;
    if (!nonnegative(receivedAt) || receivedAt > now || now - receivedAt > 15_000) continue;
    const { effectiveCpus, load1, busyFraction, stealFraction, availableMemoryBytes, activeSessions } = sample;
    if (!nonnegative(effectiveCpus) || effectiveCpus === 0 || !nonnegative(load1)
      || !nonnegative(busyFraction) || !nonnegative(stealFraction) || busyFraction + stealFraction > 1
      || !nonnegative(availableMemoryBytes) || !Number.isSafeInteger(activeSessions) || activeSessions < 0) continue;
    const pendingStarts = pending.get(member.hostId) ?? 0;
    if (!Number.isSafeInteger(pendingStarts) || pendingStarts < 0
      || availableMemoryBytes - (pendingStarts + 1) * GiB < 2 * GiB) continue;
    const rank = Math.max(load1 / effectiveCpus, busyFraction + stealFraction, (activeSessions + pendingStarts) / effectiveCpus);
    if (bestId === null || rank < bestRank || (rank === bestRank
      && (availableMemoryBytes > bestMemory || (availableMemoryBytes === bestMemory && member.hostId < bestId)))) {
      bestId = member.hostId;
      bestRank = rank;
      bestMemory = availableMemoryBytes;
    }
  }
  return bestId;
}
