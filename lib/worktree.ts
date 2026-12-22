import { execFile } from "child_process";
import { createHash } from "crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { realpath, readFile, stat } from "fs/promises";
import { basename, dirname, join, resolve } from "path";
import { promisify } from "util";
import { normalizeForComparison, samePath, toNativePath } from "./paths";
import { createGitEnvironment } from "./project-command-env";
import { loadProjectRegistry } from "./project-registry";

const execFileAsync = promisify(execFile);

// Project resolution: cwd → { projectRoot, branch }
//
// A worktree's `git rev-parse --git-common-dir` points at the *main* repo's
// .git directory, so its parent is the project root shared by all worktrees.
// Non-git directories resolve to themselves. Results are cached on globalThis
// (hot-reload safe) with a short TTL; add/remove worktree invalidates eagerly.
//
// Only what git alone knows costs a git process: a `.git` file (a linked
// worktree, a submodule) or a `.git` directory with an unusual HEAD. A plain
// checkout is read from its own `.git/HEAD`, and a cwd without `.git` is its
// own project, so a session list spawns no git for either. Nothing under
// `.git` is followed as a path: `commondir` and `gitdir` are for git alone.

export interface ProjectInfo {
  projectRoot: string;
  /** Current branch of the cwd, null for non-git dirs or detached HEAD */
  branch: string | null;
  /** True when cwd is a linked worktree (not the main checkout) */
  isWorktree: boolean;
  /** True when cwd is the top-level directory of a checkout (main or linked).
   *  False for repo subdirectories and non-git dirs — the worktree switcher
   *  is only meaningful at the top level. */
  isTopLevel: boolean;
}

export interface WorktreeInfo {
  path: string;
  branch: string | null;
  isMain: boolean;
}

declare global {
  var __piProjectCache: Map<string, { info: ProjectInfo; expiresAt: number }> | undefined;
  var __piRemovedWorktreeIndex: { projects: RemovedWorktreeSource[]; expiresAt: number } | undefined;
}

const PROJECT_CACHE_TTL_MS = 60_000;
/** One session list resolves many cwds: they share one read of the registered projects. */
const REMOVED_WORKTREE_INDEX_TTL_MS = 5_000;

/** A registered checkout, and the `.git` file path of each worktree it still records. */
interface RemovedWorktreeSource {
  root: string;
  worktreesPrefix: string;
  gitFiles: string[];
}

function realPathOrSelf(filePath: string): string {
  try {
    // Use the OS-native resolver so Windows 8.3 aliases and filesystem casing
    // canonicalize to the same identity Git reports.
    return realpathSync.native(filePath);
  } catch {
    return filePath;
  }
}

function getProjectCache(): Map<string, { info: ProjectInfo; expiresAt: number }> {
  if (!globalThis.__piProjectCache) globalThis.__piProjectCache = new Map();
  return globalThis.__piProjectCache;
}

/** Dropped, not cleared: an answer still being resolved lands in the old map, never in the new one. */
export function invalidateProjectCache(): void {
  globalThis.__piProjectCache = undefined;
  globalThis.__piRemovedWorktreeIndex = undefined;
}

export async function git(cwd: string, args: string[], timeout = 10_000): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    timeout,
    maxBuffer: 1024 * 1024,
    // Pin the message locale so error-text matching (e.g. the dirty-worktree
    // detection in the DELETE route) works regardless of system language.
    env: createGitEnvironment({ LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" }),
  });
  return stdout.trim();
}

export function fetchBranch(cwd: string, branch: string): Promise<string> {
  return git(cwd, ["fetch", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], 12_000);
}

/**
 * Proactively sanitize Git worktree metadata on Windows: Git records the
 * absolute path to the worktree's `.git` file in `.git/worktrees/<id>/gitdir`.
 * If recorded with Windows backslashes (`\`), Git's internal C path parsing
 * (`strip_suffix(path, "/.git")`) fails to match the forward-slash `/.git`
 * delimiter, which corrupts Git's worktree root resolution and causes
 * `git worktree remove` to check `<path>/.git/.git` and fail validation.
 */
export function repairWorktreeGitdirs(repoRoot: string): void {
  try {
    const worktreesDir = join(repoRoot, ".git", "worktrees");
    if (!existsSync(worktreesDir)) return;
    const entries = readdirSync(worktreesDir);
    for (const entry of entries) {
      const gitdirPath = join(worktreesDir, entry, "gitdir");
      if (!existsSync(gitdirPath)) continue;
      try {
        const content = readFileSync(gitdirPath, "utf8");
        const trimmed = content.trim();
        const normalized = trimmed.replace(/\\/g, "/");
        if (normalized !== trimmed) {
          writeFileSync(gitdirPath, normalized + "\n", "utf8");
        }
      } catch {
        // Ignore single-file read/write errors
      }
    }
  } catch {
    // Ignore worktrees directory read errors
  }
}

/** Registered projects (~/.omp/agent/projects.json) that are checkouts, with the worktrees their `.git` records. */
function removedWorktreeSources(): RemovedWorktreeSource[] {
  const cached = globalThis.__piRemovedWorktreeIndex;
  if (cached && cached.expiresAt > Date.now()) return cached.projects;
  const projects: RemovedWorktreeSource[] = [];
  for (const { path: root } of loadProjectRegistry().projects) {
    if (!existsSync(join(root, ".git"))) continue;
    const worktreesDir = join(root, ".git", "worktrees");
    const gitFiles: string[] = [];
    try {
      for (const entry of existsSync(worktreesDir) ? readdirSync(worktreesDir) : []) {
        try {
          gitFiles.push(readFileSync(join(worktreesDir, entry, "gitdir"), "utf8").trim());
        } catch {
          // No readable gitdir file: nothing to match.
        }
      }
    } catch {
      // Unreadable worktrees directory: match by the `-worktrees` prefix only.
    }
    projects.push({ root, worktreesPrefix: normalizeForComparison(`${root}-worktrees`), gitFiles });
  }
  globalThis.__piRemovedWorktreeIndex = { projects, expiresAt: Date.now() + REMOVED_WORKTREE_INDEX_TTL_MS };
  return projects;
}

/**
 * When a worktree directory no longer exists or is no longer a valid git directory
 * (worktree removed, or leftover folders like .next/ remained on Windows),
 * resolve its sessions back under the main repo root instead of letting them dangle.
 */
function inferRemovedWorktree(cwd: string): ProjectInfo | null {
  // 1. Try `<repoRoot>-worktrees/<dir>`
  const parent = dirname(cwd);
  if (parent.endsWith("-worktrees")) {
    const repoRoot = parent.slice(0, -"-worktrees".length);
    if (repoRoot && existsSync(join(repoRoot, ".git"))) {
      return { projectRoot: realPathOrSelf(repoRoot), branch: basename(cwd), isWorktree: true, isTopLevel: true };
    }
  }

  // 2. Try registered projects
  try {
    const candidateNormalized = normalizeForComparison(cwd);
    for (const { root, worktreesPrefix, gitFiles } of removedWorktreeSources()) {
      if (candidateNormalized.startsWith(worktreesPrefix)
        || gitFiles.some((gitFile) => samePath(dirname(gitFile), cwd) || samePath(gitFile, cwd))) {
        return { projectRoot: realPathOrSelf(root), branch: basename(cwd), isWorktree: true, isTopLevel: true };
      }
    }
  } catch {
    // Ignore registry lookup error
  }

  return null;
}

/** `realPathOrSelf` where the disk may be slow: the promise form has the native resolver's semantics. */
async function realPathOrSelfAsync(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    return filePath;
  }
}

/** A branch `HEAD` read without git: `refs/heads/` plus plain components (letters, digits, `_`, `-`, `.`), each
 * starting with a letter, digit or `_`. Anything else, non-ASCII names included, gets git's own answer. */
const BRANCH_HEAD_RE = /^ref: refs\/heads\/([A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*)$/;
/** A detached `HEAD`: a full-length object id (SHA-1 or SHA-256). */
const DETACHED_HEAD_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A plain checkout's own git directory (`cwd/.git`), read without git: the branch its `HEAD` names, or null when
 * detached at an object id. Undefined when git must answer: a `commondir` file (a linked gitdir, whose target is
 * never followed here) or a HEAD that is neither a plain branch nor an object id. */
async function plainCheckoutBranch(cwd: string): Promise<string | null | undefined> {
  const gitDir = join(cwd, ".git");
  if (await stat(join(gitDir, "commondir")).then(() => true, () => false)) return undefined;
  const head = (await readFile(join(gitDir, "HEAD"), "utf8")).trim();
  if (DETACHED_HEAD_RE.test(head)) return null;
  return BRANCH_HEAD_RE.exec(head)?.[1] ?? undefined;
}

/** Git's answer for a checkout that is not read directly: a `.git` file (a linked worktree, a submodule) or a
 * `.git` directory with an unusual HEAD. Only worktree toplevels collapse into the main repo. */
async function gitProject(cwd: string): Promise<ProjectInfo> {
  const out = await git(cwd, [
    "rev-parse", "--path-format=absolute",
    "--git-common-dir", "--git-dir", "--show-toplevel",
    "--abbrev-ref", "HEAD",
  ]);
  const [commonDirRaw, gitDirRaw, toplevelRaw, ref] = out.split("\n").map((l) => l.trim());
  const [commonDir, gitDir, toplevel] = [commonDirRaw, gitDirRaw, toplevelRaw].map((p) => realPathOrSelf(toNativePath(p)));
  // git prints resolved (symlink-free) paths; normalize cwd the same way
  const realCwd = realPathOrSelf(cwd);
  // For a linked worktree, --git-dir differs from --git-common-dir.
  // Only collapse *worktree toplevels* into the main repo.
  const isTopLevel = samePath(toplevel, realCwd);
  const isWorktreeTopLevel = !samePath(gitDir, commonDir) && isTopLevel;
  const topLevelProjectRoot = isWorktreeTopLevel ? dirname(commonDir) : toplevel;
  return {
    // realCwd is the symlink-free, on-disk-cased form git itself resolved;
    // use it for the non-worktree root too so the project registry and the
    // session-discovered roots produce identical strings (Windows casing).
    projectRoot: isTopLevel ? realPathOrSelf(topLevelProjectRoot) : realPathOrSelf(cwd),
    branch: ref && ref !== "HEAD" ? ref : null,
    isWorktree: isWorktreeTopLevel,
    isTopLevel,
  };
}

const MAX_PROJECT_REFRESHES = 6;
/** Expired cwds renewed in the background, waiting or running: a refresh may cost a git process or a slow network read. */
const projectRefreshes = new Set<string>();
const waitingRefreshes: string[] = [];
let refreshWorkers = 0;

async function runProjectRefreshes(): Promise<void> {
  refreshWorkers++;
  for (let cwd = waitingRefreshes.shift(); cwd !== undefined; cwd = waitingRefreshes.shift()) {
    await resolveProjectNow(cwd);
    projectRefreshes.delete(cwd);
  }
  refreshWorkers--;
}

/** `allowStale` (the session list) takes an expired answer at once and renews it in the background, so a slow
 * network drive holds up only the first list after a start. */
export async function resolveProject(cwd: string, { allowStale = false } = {}): Promise<ProjectInfo> {
  const cached = getProjectCache().get(cwd);
  if (cached && cached.expiresAt > Date.now()) return cached.info;
  if (!cached || !allowStale) return resolveProjectNow(cwd);
  if (!projectRefreshes.has(cwd)) {
    projectRefreshes.add(cwd);
    waitingRefreshes.push(cwd);
    if (refreshWorkers < MAX_PROJECT_REFRESHES) void runProjectRefreshes();
  }
  return cached.info;
}

async function resolveProjectNow(cwd: string): Promise<ProjectInfo> {
  const cache = getProjectCache();

  let info: ProjectInfo;
  try {
    // Async: this first touch of a cwd may wait on a network drive.
    const dotGit = await stat(join(cwd, ".git")).catch(() => undefined);
    if (!dotGit) {
      const inferred = inferRemovedWorktree(cwd);
      if (inferred) {
        cache.set(cwd, { info: inferred, expiresAt: Date.now() + PROJECT_CACHE_TTL_MS });
        return inferred;
      }
      // Its own project, without a branch: a subdirectory of a repository above it keeps its own identity (grouping
      // it under the repo would move where its new sessions start), and only a worktree's branch is ever read.
      info = { projectRoot: await realPathOrSelfAsync(cwd), branch: null, isWorktree: false, isTopLevel: false };
    } else {
      const branch = dotGit.isDirectory() ? await plainCheckoutBranch(cwd) : undefined;
      // A plain checkout is a top level of its own: no linked worktree, no submodule.
      info = branch === undefined
        ? await gitProject(cwd)
        : { projectRoot: await realPathOrSelfAsync(cwd), branch, isWorktree: false, isTopLevel: true };
    }
  } catch {
    const inferred = inferRemovedWorktree(cwd);
    info = inferred ?? { projectRoot: realPathOrSelf(cwd), branch: null, isWorktree: false, isTopLevel: false };
  }

  cache.set(cwd, { info, expiresAt: Date.now() + PROJECT_CACHE_TTL_MS });
  return info;
}

// ============================================================================
// Worktree operations
//
// These take any directory inside the repo (a worktree, the main checkout, or
// a subdirectory) and resolve the main repo root themselves via the git
// common dir, so callers can pass session cwds directly.
// ============================================================================

/** Main repo root (parent of the shared .git dir), or throws for non-git dirs */
async function getRepoRoot(cwd: string): Promise<string> {
  const commonDir = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return realPathOrSelf(dirname(toNativePath(commonDir)));
}

export async function listWorktrees(cwd: string): Promise<WorktreeInfo[]> {
  const repoRoot = await getRepoRoot(cwd);
  repairWorktreeGitdirs(repoRoot);
  const out = await git(cwd, ["worktree", "list", "--porcelain"]);
  const worktrees: WorktreeInfo[] = [];
  let current: (Partial<WorktreeInfo> & { prunable?: boolean }) | null = null;

  const flush = () => {
    if (current?.path) {
      // Git may emit forward-slash absolute paths on Windows; normalize before
      // comparing with API/UI paths produced by Node's path helpers.
      const worktreePath = resolve(current.path);
      // Prunable worktrees point at missing/broken gitdirs and cannot be
      // browsed or selected usefully. Also skip vanished paths even if git has
      // not marked them prunable yet.
      if (!current.prunable && existsSync(worktreePath)) {
        worktrees.push({
          path: worktreePath,
          branch: current.branch ?? null,
          isMain: samePath(worktreePath, repoRoot),
        });
      }
    }
    current = null;
  };

  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: toNativePath(line.slice("worktree ".length).trim()) };
    } else if (line.startsWith("branch ") && current) {
      current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    } else if (line.startsWith("prunable") && current) {
      current.prunable = true;
    } else if (line.trim() === "") {
      flush();
    }
  }
  flush();
  worktrees.sort((a, b) => (a.isMain ? -1 : b.isMain ? 1 : a.path.localeCompare(b.path)));
  return worktrees;
}

function findWorktreeByPath(worktrees: readonly WorktreeInfo[], candidate: string): WorktreeInfo | undefined {
  return worktrees.find((worktree) => samePath(worktree.path, candidate));
}

export function findCurrentWorktreePath(worktrees: readonly WorktreeInfo[], cwd: string): string | null {
  return findWorktreeByPath(worktrees, realPathOrSelf(cwd))?.path ?? null;
}

function sanitizeBranchForDir(branch: string): string {
  return branch.replace(/[\/\\:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Short stable suffix distinguishing branches whose sanitized directory
 *  names collide (e.g. "a/b" and "a-b" both sanitize to "a-b"). Only used on
 *  collision, so already-created worktree directories keep their names. */
function worktreeDirSuffix(branch: string): string {
  return createHash("sha256").update(branch).digest("hex").slice(0, 8);
}

/** Branch checked out at a worktree path, or null when the path is not a
 *  registered worktree (stray directory, prunable entry, or missing git). */
async function findWorktreeBranch(cwd: string, worktreePath: string): Promise<string | null> {
  try {
    const worktrees = await listWorktrees(cwd);
    return findWorktreeByPath(worktrees, worktreePath)?.branch ?? null;
  } catch {
    return null;
  }
}

export async function addWorktree(cwd: string, branch: string): Promise<{ path: string; branch: string }> {
  const trimmed = branch.trim();
  if (!trimmed) throw new Error("Branch name is required");
  // git-ref sanity: a bare positional like `--force` would be read as flags by
  // `git worktree add -b`; whitespace, `..`, and leading/trailing dots are
  // rejected by git's own ref rules (and `@{` is reflog syntax).
  if (trimmed.startsWith("-")) throw new Error(`Invalid branch name: ${branch}`);
  if (/[\s\x00-\x1f\x7f~^:?*[\]\\]/.test(trimmed)) throw new Error(`Invalid branch name: ${branch}`);
  if (trimmed.includes("..") || trimmed.startsWith(".") || trimmed.endsWith(".") || trimmed.endsWith(".lock")) {
    throw new Error(`Invalid branch name: ${branch}`);
  }

  const dirName = sanitizeBranchForDir(trimmed);
  if (!dirName) throw new Error(`Invalid branch name: ${branch}`);

  const repoRoot = await getRepoRoot(cwd);
  const baseDir = `${resolve(repoRoot)}-worktrees`;
  // sanitizeBranchForDir is not injective ("a/b" and "a-b" both map to
  // "a-b"), so a plain exists check refuses the second branch. The base name
  // is kept as-is so already-created worktrees keep working; only on a real
  // collision does the directory gain a short hash of the branch name.
  let worktreePath = join(baseDir, dirName);
  if (existsSync(worktreePath)) {
    const owner = await findWorktreeBranch(cwd, worktreePath);
    if (owner === trimmed) {
      throw new Error(`Directory already exists: ${worktreePath}`);
    }
    const disambiguated = join(baseDir, `${dirName}-${worktreeDirSuffix(trimmed)}`);
    if (existsSync(disambiguated)) {
      const disambiguatedOwner = await findWorktreeBranch(cwd, disambiguated);
      if (disambiguatedOwner === trimmed) {
        throw new Error(`Directory already exists: ${disambiguated}`);
      }
      // Distinct error: the directory is taken by something other than this
      // branch and even the hash-suffixed fallback is occupied, so no safe
      // directory can be picked automatically.
      throw new Error(
        `Worktree directory already exists for a different branch: ${disambiguated}` +
          (disambiguatedOwner ? ` (checked out branch: ${disambiguatedOwner})` : " (not a registered worktree)"),
      );
    }
    worktreePath = disambiguated;
  }
  mkdirSync(baseDir, { recursive: true });
  if (lstatSync(baseDir).isSymbolicLink() || !samePath(realPathOrSelf(baseDir), baseDir)) throw new Error("Worktree directory must not be a symbolic link");

  const exists = (ref: string) => git(repoRoot, ["rev-parse", "--verify", "--quiet", ref]).then(() => true, () => false);
  const branchExists = await exists(`refs/heads/${trimmed}`);
  if (!branchExists) await fetchBranch(repoRoot, trimmed).catch(() => {});
  const onOrigin = !branchExists && await exists(`refs/remotes/origin/${trimmed}`);

  const posixWorktreePath = worktreePath.replace(/\\/g, "/");
  try {
    if (branchExists) {
      await git(repoRoot, ["worktree", "add", "--", posixWorktreePath, trimmed]);
    } else if (onOrigin) {
      await git(repoRoot, ["worktree", "add", "--track", "-b", trimmed, "--", posixWorktreePath, `origin/${trimmed}`]);
    } else {
      await git(repoRoot, ["worktree", "add", "-b", trimmed, "--", posixWorktreePath]);
    }
  } catch (error) {
    throw new Error(extractGitError(error));
  }

  repairWorktreeGitdirs(repoRoot);
  invalidateProjectCache();
  return { path: worktreePath, branch: trimmed };
}

export async function removeWorktree(cwd: string, worktreePath: string, force = false, stillRemovable: () => boolean = () => true): Promise<boolean> {
  const repoRoot = await getRepoRoot(cwd);
  repairWorktreeGitdirs(repoRoot);
  const worktrees = await listWorktrees(cwd);
  // Compare on the same canonical form listWorktrees produces (resolve +
  // case-fold on win32): the client body value may use a drive-letter case
  // variant or forward slashes, and an exact string compare would reject a
  // legitimate worktree with a misleading not_a_worktree error.
  const target = findWorktreeByPath(worktrees, worktreePath);
  if (!target) throw new Error(`Not a worktree of this repository: ${worktreePath}`);
  if (target.isMain) throw new Error("Cannot remove the main worktree");

  const posixPath = target.path.replace(/\\/g, "/");
  if (!stillRemovable()) return false;
  try {
    await git(cwd, ["worktree", "remove", ...(force ? ["--force"] : []), posixPath]);
  } catch (error) {
    throw new Error(extractGitError(error));
  }


  try {
    await git(repoRoot, ["worktree", "prune"]);
  } catch {
    // Ignore prune errors
  }

  invalidateProjectCache();
  return true;
}

export function extractGitError(error: unknown): string {
  const stderr = (error as { stderr?: string }).stderr;
  if (typeof stderr === "string" && stderr.trim()) return stderr.trim();
  return error instanceof Error ? error.message : String(error);
}
