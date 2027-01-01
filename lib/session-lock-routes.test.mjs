import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { lockGate, LOCK_ROUTES } from "./session-lock-routes.ts";
import * as lock from "./session-lock.ts";
import { requestOwner } from "./web-auth.ts";
import { workspaceMarkKeys } from "./workspace-mark.ts";
import { ROUTE_MODULES } from "../server/routes.ts";
import { closeHostLink } from "./hosts/hub.ts";
import { linkLocalDaemon } from "./hosts/link-driver.test-helper.mjs";

const hostsRoute = await import("../app/api/hosts/route.ts");
const browseRoute = await import("../app/api/cwd/browse/route.ts");

const SESSION_ID = "00000000-0000-4000-8000-0000000000aa";
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function requestFor(browser, path, init = {}) {
  return new Request(`http://localhost${path}`, {
    ...init,
    headers: { cookie: `omp_web_session=${browser}`, ...(init.headers ?? {}) },
  });
}

function ownerOf(browser) {
  return requestOwner(requestFor(browser, "/api/lock"));
}

function jsonPost(browser, path, body) {
  return requestFor(browser, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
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

test("the lock route table lists every API route", () => {
  assert.deepEqual(Object.keys(LOCK_ROUTES).sort(), Object.keys(ROUTE_MODULES).sort());
});

test("the gate extracts ids and paths from params, queries and cloned JSON bodies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-lock-routes-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  mkdirSync(join(dir, "omp-web"), { recursive: true });
  writeFileSync(join(dir, "omp-web", "pools.json"), JSON.stringify({ version: 1, pools: poolsFixture }));
  try {
    const alice = ownerOf("alice");
    lock.setupPin(alice, "1234");
    lock.setSessionProtected(SESSION_ID, true);
    lock.setWorkspaceProtected(["/secret"], true);
    lock.setWorkspaceProtected(["pool:p1:proj1"], true);
    lock.lockOwner(alice);

    for (const [key, params] of [
      ["agent/[id]", { id: SESSION_ID }],
      ["agent/[id]/bash-output", { id: SESSION_ID }],
      ["sessions/[id]", { id: SESSION_ID }],
      ["sessions/[id]/usage", { id: SESSION_ID }],
      ["sessions/[id]/wakeups", { id: SESSION_ID }],
    ]) {
      const gated = await lockGate(key, requestFor("alice", "/api/x"), params);
      assert.equal(gated?.status, 423, key);
      assert.equal((await gated.json()).code, "session_locked");
    }

    const upload = jsonPost("alice", "/api/files/secret/file.txt?hostId=local", { hostId: "local", uploads: [{ id: "u1", name: "a.txt" }] });
    assert.equal((await lockGate("files/[...path]", upload, { path: ["secret", "file.txt"] }))?.status, 423);
    assert.deepEqual(await upload.json(), { hostId: "local", uploads: [{ id: "u1", name: "a.txt" }] }, "the handler still gets its body");
    assert.equal(await lockGate("files/[...path]", jsonPost("alice", "/api/files/visible/a.txt", {}), { path: ["visible", "a.txt"] }), null);

    assert.equal((await lockGate("agent/new", jsonPost("alice", "/api/agent/new", { cwd: "/secret/proj" }), {}))?.status, 423);
    assert.equal(await lockGate("agent/new", jsonPost("alice", "/api/agent/new", { cwd: "/visible/proj" }), {}), null);
    assert.equal((await lockGate("agent/new", jsonPost("alice", "/api/agent/new", { poolId: "p1", projectId: "proj1", creationId: "c" }), {}))?.status, 423);

    assert.equal((await lockGate("mcp", requestFor("alice", "/api/mcp?cwd=/secret"), {}))?.status, 423);
    assert.equal(await lockGate("mcp", requestFor("alice", "/api/mcp?cwd=/visible"), {}), null);
    assert.equal((await lockGate("mcp", requestFor("alice", "/api/mcp", {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: SESSION_ID, action: "reload" }),
    }), {}))?.status, 423);

    const patchProjects = requestFor("alice", "/api/projects", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ updates: [{ cwd: "/visible" }, { cwd: "/secret" }] }),
    });
    assert.equal((await lockGate("projects", patchProjects, {}))?.status, 423);
    const patchPool = requestFor("alice", "/api/projects", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ poolId: "p1", updates: [{ projectId: "proj1", alias: "Renamed" }] }),
    });
    assert.equal((await lockGate("projects", patchPool, {}))?.status, 423);
    const addOrigin = jsonPost("alice", "/api/projects", { poolId: "p1", origin: "https://example.com/proj.git" });
    assert.equal((await lockGate("projects", addOrigin, {}))?.status, 423);

    assert.equal((await lockGate("notifications/answer", jsonPost("alice", "/api/notifications/answer", { sessionId: SESSION_ID, requestId: "r", response: { confirmed: true } }), {}))?.status, 423);
    assert.equal((await lockGate("notifications/answer", jsonPost("alice", "/api/notifications/answer", { sessionId: uuid(99), requestId: "r", response: { confirmed: true } }), {})), null);

    assert.equal((await lockGate("stt", requestFor("alice", `/api/stt?scope=${SESSION_ID}`), {}))?.status, 423);
    assert.equal((await lockGate("stt", requestFor("alice", `/api/stt?scope=${encodeURIComponent("new:/secret/draft")}`), {}))?.status, 423);
    assert.equal(await lockGate("stt", requestFor("alice", `/api/stt?scope=${encodeURIComponent("new:/visible/draft")}`), {}), null);

    const content = JSON.stringify({ type: "session", version: 3, id: uuid(98), cwd: "/secret" });
    assert.equal((await lockGate("sessions/import", jsonPost("alice", "/api/sessions/import", { fileName: "x.jsonl", content }), {}))?.status, 423);

    // Pool projects are hidden from GET /api/hosts while locked.
    const hostsBody = await (await hostsRoute.GET(requestFor("alice", "/api/hosts"))).json();
    assert.deepEqual(hostsBody.pools[0].projects, []);

    // An unlocked owner (or no PIN) passes through even for a hidden target.
    lock.unlockOwner(alice, "1234");
    assert.equal(await lockGate("sessions/[id]", requestFor("alice", "/api/sessions/x"), { id: SESSION_ID }), null);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cwd/browse hides protected directories and answers 423 inside a protected folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-lock-browse-"));
  const base = mkdtempSync(join(tmpdir(), "omp-web-lock-browse-tree-"));
  mkdirSync(join(base, "secret"), { recursive: true });
  mkdirSync(join(base, "visible"), { recursive: true });
  mkdirSync(join(base, "secret", "inner"), { recursive: true });
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  globalThis.__ompHostLists = undefined;
  await linkLocalDaemon();
  try {
    const alice = ownerOf("alice");
    lock.setupPin(alice, "1234");
    lock.setWorkspaceProtected(workspaceMarkKeys({ path: join(base, "secret") }), true);
    lock.lockOwner(alice);

    const listing = await browseRoute.GET(requestFor("alice", `/api/cwd/browse?path=${encodeURIComponent(base)}`));
    assert.equal(listing.status, 200);
    const names = (await listing.json()).directories.map((entry) => entry.name).sort();
    assert.deepEqual(names, ["visible"], "the protected folder is left out of its parent's listing");

    const inside = await browseRoute.GET(requestFor("alice", `/api/cwd/browse?path=${encodeURIComponent(join(base, "secret"))}`));
    assert.equal(inside.status, 423);
    assert.equal((await inside.json()).code, "session_locked");

    lock.unlockOwner(alice, "1234");
    const unlocked = await browseRoute.GET(requestFor("alice", `/api/cwd/browse?path=${encodeURIComponent(base)}`));
    assert.deepEqual((await unlocked.json()).directories.map((entry) => entry.name).sort(), ["secret", "visible"]);
  } finally {
    closeHostLink("local");
    globalThis.__ompHostLists = undefined;
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  }
});
