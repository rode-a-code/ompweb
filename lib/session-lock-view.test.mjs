import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { closeHostLink } from "./hosts/hub.ts";
import { listSessionsAllHosts } from "./hosts/session-index.ts";
import { linkLocalDaemon, listedSession } from "./hosts/link-driver.test-helper.mjs";
import * as lock from "./session-lock.ts";
import { lockSummaryFor, lockViewFor, protectsPath, protectsPlace, protectsSession } from "./session-lock-view.ts";
import { lockGate } from "./session-lock-routes.ts";
import { requestOwner } from "./web-auth.ts";
import { poolManagedProject, resolveWorkspacePlace } from "./hosts/pools.ts";
import { workspaceMarkKeys } from "./workspace-mark.ts";
import { effectiveLevel } from "./notification-levels.ts";
import { loadNotificationLevels, setWorkspaceNotificationLevel } from "./notification-level-registry.ts";
import { closeNotificationStore, listHistory, recordHistory } from "./notification-store.ts";
import { DEFAULT_SESSION_CATEGORIES } from "./session-categories.ts";
import { setSessionCategory } from "./session-category-registry.ts";

const sessionsRoute = await import("../app/api/sessions/route.ts");
const projectsRoute = await import("../app/api/projects/route.ts");
const historyRoute = await import("../app/api/notifications/history/route.ts");
const categoriesRoute = await import("../app/api/session-categories/route.ts");

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function session(id, cwd, extra = {}) {
  return { ...listedSession(id, cwd), projectRoot: cwd, projectKey: cwd, ...extra };
}

function requestFor(browser, path, init = {}) {
  return new Request(`http://localhost${path}`, {
    ...init,
    headers: { cookie: `omp_web_session=${browser}`, ...(init.headers ?? {}) },
  });
}

function ownerOf(browser) {
  return requestOwner(requestFor(browser, "/api/lock"));
}

async function withDaemon({ sessions, projects = [], pools = [] }, run) {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-lock-view-"));
  mkdirSync(join(dir, "omp-web"), { recursive: true });
  if (pools.length > 0) writeFileSync(join(dir, "omp-web", "pools.json"), JSON.stringify({ version: 1, pools }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  globalThis.__ompHostLists = undefined;
  await linkLocalDaemon({
    listSessions: () => sessions,
    listProjects: () => projects.map((project) => ({ hidden: false, addedAt: "2026-01-01T00:00:00.000Z", ...project })),
  });
  try {
    return await run(dir);
  } finally {
    closeHostLink("local");
    closeNotificationStore();
    globalThis.__ompHostLists = undefined;
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

const poolsFixture = [{
  id: "p1",
  label: "Pool",
  enabled: true,
  members: [{ hostId: "local", projectsRoot: "/clones", provisioned: true, draining: false }],
  projects: [{
    id: "proj1",
    name: "Proj",
    origin: "https://example.com/proj.git",
    clonePaths: { local: "/poolclone" },
    addedAt: "2026-01-01T00:00:00.000Z",
    hidden: false,
  }],
}];

test("while locked protected sessions, workspace and pool sessions are filtered and 423; a nested project stays visible; old ETags do not 304", async () => {
  const ID = { ws: uuid(1), nested: uuid(2), worktree: uuid(3), pool: uuid(4), own: uuid(5), visible: uuid(6) };
  const hiddenIds = [ID.own, ID.pool, ID.worktree, ID.ws].sort();
  const sessions = [
    session(ID.ws, "/a"),
    session(ID.nested, "/a/b"),
    session(ID.worktree, "/a-worktrees/w", { projectRoot: "/a", projectKey: "/a" }),
    session(ID.pool, "/poolclone"),
    session(ID.own, "/other"),
    session(ID.visible, "/visible"),
  ];
  const projects = [{ path: "/a" }, { path: "/a/b" }, { path: "/visible" }, { path: "/other" }];
  await withDaemon({ sessions, projects, pools: poolsFixture }, async () => {
    const alice = ownerOf("alice");
    const bob = ownerOf("bob");
    lock.setupPin(alice, "1234");
    lock.setSessionProtected(ID.own, true);
    lock.setWorkspaceProtected(["/a"], true);
    lock.setWorkspaceProtected(workspaceMarkKeys(poolManagedProject(poolsFixture[0], poolsFixture[0].projects[0])), true);

    const before = await sessionsRoute.GET(requestFor("alice", "/api/sessions"));
    assert.equal(before.status, 200);
    const etag = before.headers.get("etag");
    assert.ok(etag);
    const beforeBody = await before.json();
    assert.equal(beforeBody.sessions.length, 6);
    assert.equal(beforeBody.lock.unlocked, true);

    const view = lockViewFor(bob);
    assert.ok(view);
    assert.equal(view.path(undefined, "/a/b/file.txt"), false, "a separate project nested in a protected folder is its own");
    assert.equal(view.path(undefined, "/a/other/file.txt"), true);
    assert.equal(view.path(undefined, "/a-worktrees/w/file.txt"), true);
    assert.equal(view.path(undefined, "/poolclone/file.txt"), true);
    assert.equal(view.path(undefined, "/poolclone-worktrees/x/file.txt"), true);
    assert.equal(view.path(undefined, "/visible/file.txt"), false);
    assert.equal(view.place({ cwd: "/a/b", projectRoot: "/a/b" }), false);
    assert.equal(view.place({ poolId: "p1", projectId: "proj1" }), true);
    assert.equal(view.session(ID.own), true);
    assert.equal(view.session(ID.visible), false);
    assert.equal(protectsPath(undefined, "/a/x"), true);
    assert.equal(protectsPlace({ poolId: "p1", projectId: "proj1" }), true);
    assert.equal(protectsSession(ID.own), true);
    assert.equal(protectsSession(ID.visible), false);

    lock.lockOwner(alice);
    const conditional = await sessionsRoute.GET(requestFor("alice", "/api/sessions", { headers: { "if-none-match": etag } }));
    assert.equal(conditional.status, 200, "an ETag from before the lock must not 304");
    const body = await conditional.json();
    assert.deepEqual(body.sessions.map((entry) => entry.id), [ID.nested, ID.visible]);
    assert.equal(body.lock.configured, true);
    assert.equal(body.lock.unlocked, false);
    assert.equal(body.lock.autoLockMinutes, 30);
    assert.deepEqual(body.lock.ids, hiddenIds);
    assert.deepEqual(body.lock.sessions, []);
    assert.deepEqual(body.lock.workspaces, []);

    const bobBody = await (await sessionsRoute.GET(requestFor("bob", "/api/sessions"))).json();
    assert.deepEqual(bobBody.sessions.map((entry) => entry.id), [ID.nested, ID.visible]);

    const byId = await (await sessionsRoute.GET(requestFor("alice", `/api/sessions?id=${ID.ws}`))).json();
    assert.deepEqual(byId.sessions, []);
    assert.equal(byId.lock.unlocked, false);

    for (const id of [ID.ws, ID.worktree, ID.pool, ID.own]) {
      const gated = await lockGate("sessions/[id]", requestFor("alice", `/api/sessions/${id}`), { id });
      assert.equal(gated?.status, 423, `${id} must answer 423, not 404`);
      assert.equal((await gated.json()).code, "session_locked");
    }
    assert.equal(await lockGate("sessions/[id]", requestFor("alice", `/api/sessions/${ID.nested}`), { id: ID.nested }), null);
    assert.equal(await lockGate("sessions/[id]", requestFor("bob", `/api/sessions/${ID.visible}`), { id: ID.visible }), null);

    const projectsBody = await (await projectsRoute.GET(requestFor("alice", "/api/projects"))).json();
    const projectKeys = projectsBody.projects.map((project) => (project.poolId ? `pool:${project.poolId}:${project.projectId}` : project.path));
    assert.ok(!projectKeys.includes("/a"));
    assert.ok(!projectKeys.includes("pool:p1:proj1"));
    assert.ok(projectKeys.includes("/a/b"));
    assert.ok(projectKeys.includes("/visible"));
    assert.equal(projectsBody.lock.unlocked, false);
    assert.deepEqual(projectsBody.lock.ids, hiddenIds);

    lock.unlockOwner(alice, "1234");
    const after = await (await sessionsRoute.GET(requestFor("alice", "/api/sessions"))).json();
    assert.equal(after.sessions.length, 6);
    assert.deepEqual(lockSummaryFor(alice).ids, hiddenIds);
  });
});

test("without a PIN marks hide nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-lock-nopin-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  mkdirSync(join(dir, "omp-web"), { recursive: true });
  const id = uuid(21);
  writeFileSync(join(dir, "omp-web", "session-lock.json"), JSON.stringify({
    version: 1,
    pinHash: null,
    autoLockMinutes: 30,
    sessions: [id],
    workspaces: ["/secret"],
  }));
  try {
    assert.equal(lockViewFor("bob"), null);
    assert.equal(protectsSession(id), false);
    assert.equal(protectsPath(undefined, "/secret/file"), false);
    const summary = lockSummaryFor("bob");
    assert.equal(summary.configured, false);
    assert.equal(summary.unlocked, true);
    assert.deepEqual(summary.ids, []);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("after a restart a live wrapper with only host and cwd stays protected for worktrees and pool clones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-lock-restart-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const previousSessions = globalThis.__ompSessions;
  process.env.PI_CODING_AGENT_DIR = dir;
  mkdirSync(join(dir, "omp-web"), { recursive: true });
  writeFileSync(join(dir, "omp-web", "pools.json"), JSON.stringify({ version: 1, pools: poolsFixture }));
  globalThis.__ompHostLists = undefined;
  try {
    // No daemon, no cached session lists: only a live adopted wrapper and its host+cwd.
    const worktreePlace = resolveWorkspacePlace("local", "/repo-worktrees/feature/src");
    assert.equal(worktreePlace.projectRoot, "/repo");
    assert.deepEqual(workspaceMarkKeys(worktreePlace).includes("/repo"), true);
    const poolPlace = resolveWorkspacePlace("local", "/.poolclone_worktrees/session/abc/src");
    assert.equal(poolPlace.projectRoot, "/poolclone");
    assert.equal(poolPlace.projectKey, "pool:p1:proj1");
    assert.deepEqual(workspaceMarkKeys(poolPlace).includes("pool:p1:proj1"), true);

    lock.setupPin("alice", "1234");
    lock.setWorkspaceProtected(["/repo"], true);
    lock.setWorkspaceProtected(["pool:p1:proj1"], true);
    setWorkspaceNotificationLevel(["/repo"], "off");
    setWorkspaceNotificationLevel(["pool:p1:proj1"], "off");
    const levels = loadNotificationLevels();
    assert.equal(effectiveLevel(levels, [], workspaceMarkKeys(worktreePlace)), "off");
    assert.equal(effectiveLevel(levels, [], workspaceMarkKeys(poolPlace)), "off");

    globalThis.__ompSessions = new Map([
      ["w1", { sessionId: "w1", cwd: "/repo-worktrees/feature/src", host: { id: "local" }, workspacePlace: { hostId: "local", cwd: "/repo-worktrees/feature/src" } }],
      ["w2", { sessionId: "w2", cwd: "/.poolclone_worktrees/session/abc/src", host: { id: "local" }, workspacePlace: { hostId: "local", cwd: "/.poolclone_worktrees/session/abc/src" } }],
    ]);
    const view = lockViewFor("bob");
    assert.ok(view);
    assert.equal(view.session("w1"), true, "a worktree session stays hidden after a restart");
    assert.equal(view.session("w2"), true, "a pool clone worktree session stays hidden after a restart");
  } finally {
    globalThis.__ompSessions = previousSessions;
    globalThis.__ompHostLists = undefined;
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("history clear-all keeps hidden entries; mark-read and delete of a hidden entry are ignored; categories hide hidden sessions", async () => {
  const ID = { hidden: uuid(11), visible: uuid(12) };
  const sessions = [session(ID.hidden, "/secret"), session(ID.visible, "/open")];
  await withDaemon({ sessions, projects: [{ path: "/secret" }, { path: "/open" }] }, async () => {
    await listSessionsAllHosts();
    const alice = ownerOf("alice");
    lock.setupPin(alice, "1234");
    lock.setWorkspaceProtected(["/secret"], true);
    recordHistory({ type: "completed", sessionId: ID.hidden, sessionName: "Hidden" });
    recordHistory({ type: "completed", sessionId: ID.visible, sessionName: "Visible" });
    const categoryId = DEFAULT_SESSION_CATEGORIES[0].id;
    setSessionCategory(ID.hidden, categoryId);
    setSessionCategory(ID.visible, categoryId);
    lock.lockOwner(alice);

    const listed = await (await historyRoute.GET(requestFor("alice", "/api/notifications/history"))).json();
    assert.deepEqual(listed.entries.map((entry) => entry.id), [`${ID.visible}:completed`]);

    const patched = await historyRoute.PATCH(new Request("http://localhost/api/notifications/history", {
      method: "PATCH",
      headers: { cookie: "omp_web_session=alice", "content-type": "application/json" },
      body: JSON.stringify({ ids: [`${ID.hidden}:completed`, `${ID.visible}:completed`] }),
    }));
    assert.equal(patched.status, 200);
    const afterPatch = new Map(listHistory().map((entry) => [entry.id, entry.read]));
    assert.equal(afterPatch.get(`${ID.hidden}:completed`), false, "a hidden entry is not marked read");
    assert.equal(afterPatch.get(`${ID.visible}:completed`), true);

    const deletedOne = await historyRoute.DELETE(requestFor("alice", `/api/notifications/history?id=${ID.hidden}:completed`, { method: "DELETE" }));
    assert.equal(deletedOne.status, 200);
    assert.equal(listHistory().some((entry) => entry.id === `${ID.hidden}:completed`), true, "deleting a hidden entry is ignored");

    const cleared = await historyRoute.DELETE(requestFor("alice", "/api/notifications/history?all=1", { method: "DELETE" }));
    assert.equal(cleared.status, 200);
    assert.deepEqual(listHistory().map((entry) => entry.id), [`${ID.hidden}:completed`], "clear-all removes only visible entries");

    const categories = await (await categoriesRoute.GET(requestFor("alice", "/api/session-categories"))).json();
    assert.deepEqual(Object.keys(categories.sessions), [ID.visible]);

    lock.unlockOwner(alice, "1234");
    const afterUnlock = await (await historyRoute.GET(requestFor("alice", "/api/notifications/history"))).json();
    assert.deepEqual(afterUnlock.entries.map((entry) => entry.id), [`${ID.hidden}:completed`]);
    assert.equal(afterUnlock.entries[0].read, false);
  });
});
