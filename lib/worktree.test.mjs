import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fs from "node:fs";
import { mockBuiltin } from "../tests/mock-builtin.mjs";

const { addWorktree, invalidateProjectCache, listWorktrees, removeWorktree, repairWorktreeGitdirs, resolveProject } = await import("./worktree.ts");
const { samePath } = await import("./paths.ts");
function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, "-c", "safe.directory=*", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

test("discovers the main checkout and linked worktrees without retaining prunable paths", async (t) => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
  } catch {
    t.skip("git is not installed");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "omp-web-worktree-test-"));
  const repo = join(root, "repo");
  const worktreeBase = `${repo}-worktrees`;
  try {
    git(root, ["init", repo]);
    git(repo, ["config", "user.email", "omp-web@example.invalid"]);
    git(repo, ["config", "user.name", "omp-web test"]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "fixture"]);
    const main = await resolveProject(repo);
    assert.equal(main.isWorktree, false);
    assert.equal(main.isTopLevel, true);
    assert.ok(main.branch);

    const created = await addWorktree(repo, "feature/test");
    assert.equal(created.branch, "feature/test");
    assert.equal(existsSync(created.path), true);

    const worktrees = await listWorktrees(repo);
    assert.equal(worktrees.length, 2);
    assert.equal(worktrees[0].isMain, true);
    assert.ok(worktrees.some((entry) => samePath(entry.path, created.path) && entry.branch === "feature/test"));

    const linked = await resolveProject(created.path);
    assert.equal(linked.projectRoot, main.projectRoot);
    assert.equal(linked.isWorktree, true);
    assert.equal(linked.branch, "feature/test");
    // Verify repairWorktreeGitdirs fixes Windows backslashes
    const worktreeGitdir = join(repo, ".git", "worktrees", "feature-test", "gitdir");
    if (existsSync(worktreeGitdir)) {
      const backslashedPath = join(created.path, ".git").replace(/\//g, "\\");
      writeFileSync(worktreeGitdir, backslashedPath + "\n", "utf8");
      repairWorktreeGitdirs(repo);
      const repairedContent = readFileSync(worktreeGitdir, "utf8").trim();
      assert.ok(!repairedContent.includes("\\"));
    }

    await removeWorktree(repo, created.path, true);
    assert.equal(existsSync(created.path), false);

    // When a directory still exists after removal (e.g. leftover .next/ on Windows),
    // resolveProject should still infer the project root back to the main repo.
    const dummyLeftover = join(worktreeBase, "dummy-branch");
    const inferred = await resolveProject(dummyLeftover);
    assert.equal(inferred.projectRoot, main.projectRoot);
    assert.equal(inferred.isWorktree, true);
    assert.equal(inferred.isTopLevel, true);
  } finally {
    rmSync(worktreeBase, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("slash and dash branches with the same sanitized name get distinct worktree dirs", async (t) => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
  } catch {
    t.skip("git is not installed");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "omp-web-worktree-test-"));
  const repo = join(root, "repo");
  const worktreeBase = `${repo}-worktrees`;
  try {
    git(root, ["init", repo]);
    git(repo, ["config", "user.email", "omp-web@example.invalid"]);
    git(repo, ["config", "user.name", "omp-web test"]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "fixture"]);

    // The pre-existing dir for a-b must keep its name (backwards compat).
    const dashed = await addWorktree(repo, "a-b");
    assert.equal(dashed.branch, "a-b");
    assert.ok(dashed.path.endsWith("a-b"));
    // a/b sanitizes to the same base name; it must not be refused, and it
    // must not reuse the a-b worktree's directory.
    const slashed = await addWorktree(repo, "a/b");
    assert.equal(slashed.branch, "a/b");
    assert.notEqual(slashed.path, dashed.path);
    assert.equal(existsSync(slashed.path), true);
    const worktrees = await listWorktrees(repo);
    assert.ok(worktrees.some((entry) => samePath(entry.path, dashed.path) && entry.branch === "a-b"));
    assert.ok(worktrees.some((entry) => samePath(entry.path, slashed.path) && entry.branch === "a/b"));
    // Re-adding the same branch is still refused with the plain error.
    await assert.rejects(() => addWorktree(repo, "a-b"), /Directory already exists/);
  } finally {
    rmSync(worktreeBase, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

/** A cwd that is no checkout of its own: its own root, without a branch. A missing one keeps the path as given. */
const ownRoot = (cwd) => ({ projectRoot: existsSync(cwd) ? realpathSync.native(cwd) : cwd, branch: null, isWorktree: false, isTopLevel: false });
/** `resolveProject` caches per cwd for a minute: every look below is a cold one. */
const coldProject = async (cwd) => { invalidateProjectCache(); return resolveProject(cwd); };

test("resolveProject reads a plain checkout from its own files and asks git only where it must", async (t) => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
  } catch {
    t.skip("git is not installed");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "omp-web-resolve-project-"));
  const repo = join(root, "repo");
  const worktreeBase = `${repo}-worktrees`;
  // An empty project registry, as a fresh install has: no removed worktree can be inferred from it.
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    git(root, ["init", repo]);
    git(repo, ["config", "user.email", "omp-web@example.invalid"]);
    git(repo, ["config", "user.name", "omp-web test"]);
    git(repo, ["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "fixture"]);
    const branch = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const top = { projectRoot: realpathSync.native(repo), branch, isWorktree: false, isTopLevel: true };

    // Plain: the checkout's own `.git/HEAD` names the branch, and cwd is the top level. No git runs.
    assert.deepEqual(await coldProject(repo), top);
    // Subdirectory: no `.git` of its own, so a project of its own; the repository's branch is not carried along.
    mkdirSync(join(repo, "src"));
    assert.deepEqual(await coldProject(join(repo, "src")), ownRoot(join(repo, "src")));
    // Linked worktree: `.git` is a file, which only git can follow; its toplevel collapses into the main repo.
    const created = await addWorktree(repo, "feature/plain");
    assert.equal(statSync(join(created.path, ".git")).isFile(), true);
    assert.deepEqual(await coldProject(created.path), { ...top, branch: "feature/plain", isWorktree: true });
    // Detached: HEAD holds the object id.
    git(repo, ["checkout", "--detach", "-q"]);
    assert.deepEqual(await coldProject(repo), { ...top, branch: null });
    // Unusual HEAD: git's own answer, for a branch name this resolver does not read ...
    git(repo, ["update-ref", "refs/heads/-dash", "HEAD"]);
    git(repo, ["symbolic-ref", "HEAD", "refs/heads/-dash"]);
    assert.deepEqual(await coldProject(repo), { ...top, branch: "-dash" });
    // ... and for a malformed one, which git refuses: a directory that is a project of its own.
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/a b\n");
    assert.deepEqual(await coldProject(repo), ownRoot(repo));

    // A `.git` directory with a `commondir` file is a linked gitdir: git alone follows its target.
    const linked = join(root, "gitdir-dir");
    mkdirSync(join(linked, ".git"), { recursive: true });
    writeFileSync(join(linked, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
    writeFileSync(join(linked, ".git", "commondir"), "../../repo/.git\n");
    assert.deepEqual(await coldProject(linked), { projectRoot: top.projectRoot, branch, isWorktree: true, isTopLevel: true });
    writeFileSync(join(linked, ".git", "commondir"), "/nonexistent/gitdir\n");
    assert.deepEqual(await coldProject(linked), ownRoot(linked));

    // Non-git and missing directories are their own project.
    mkdirSync(join(root, "notes"));
    assert.deepEqual(await coldProject(join(root, "notes")), ownRoot(join(root, "notes")));
    assert.deepEqual(await coldProject(join(root, "missing")), ownRoot(join(root, "missing")));
  } finally {
    invalidateProjectCache();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(worktreeBase, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveProject's first touch of a cwd is asynchronous: a plain checkout needs no synchronous filesystem call", async (t) => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
  } catch {
    t.skip("git is not installed");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "omp-web-project-touch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  git(root, ["init", repo]);
  git(repo, ["config", "user.email", "omp-web@example.invalid"]);
  git(repo, ["config", "user.name", "omp-web test"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-m", "fixture"]);

  const touched = [];
  const counting = (name) => {
    const real = fs[name];
    const counted = (...args) => { touched.push(name); return real(...args); };
    counted.native = (...args) => { touched.push(`${name}.native`); return real.native(...args); };
    return counted;
  };
  await mockBuiltin(t, "node:fs", Object.fromEntries(["existsSync", "statSync", "lstatSync", "realpathSync"].map((name) => [name, counting(name)])));
  const { invalidateProjectCache: forget, resolveProject: resolve } = await import("./worktree.ts?fresh=async-touch");
  const top = { projectRoot: realpathSync.native(repo), isWorktree: false, isTopLevel: true };
  const branch = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  touched.length = 0;
  assert.deepEqual(await resolve(repo), { ...top, branch });
  assert.deepEqual(touched, [], "the stat of `.git`, the HEAD read and the realpath all wait asynchronously");
  git(repo, ["checkout", "--detach", "-q"]);
  forget();
  touched.length = 0;
  assert.deepEqual(await resolve(repo), { ...top, branch: null });
  assert.deepEqual(touched, []);
});

test("the session list takes an expired project at once and renews it behind; everyone else waits for the new answer", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "omp-web-project-stale-")));
  t.after(() => { invalidateProjectCache(); rmSync(root, { recursive: true, force: true }); });
  const old = { projectRoot: "/old", branch: null, isWorktree: false, isTopLevel: false };
  const expire = () => globalThis.__piProjectCache.set(root, { info: old, expiresAt: 0 });
  await resolveProject(root);

  expire();
  assert.equal((await resolveProject(root)).projectRoot, root);

  expire();
  assert.equal((await resolveProject(root, { allowStale: true })).projectRoot, "/old");
  for (let i = 0; i < 200 && globalThis.__piProjectCache.get(root).expiresAt === 0; i++) await new Promise((done) => setTimeout(done, 10));
  assert.equal((await resolveProject(root, { allowStale: true })).projectRoot, root);
});
