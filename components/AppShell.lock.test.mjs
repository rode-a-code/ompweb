import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { fakeIndexedDB } from "../tests/fake-indexeddb.mjs";
import React from "react";
const { act, cleanup, render, within } = await import("@testing-library/react/pure.js");

// A lock closes the protected chat and the unlock opens it again, with the real AppShell against a fake server.

class FakeSharedWorker {
  constructor() {
    this.port = { onmessage: null, start() {}, postMessage() {} };
  }
}

/** A session of a worktree that has since been removed from disk: the server still files it under the project. */
const SESSION = {
  id: "s1", path: "", cwd: "/workspace-worktrees/gone", projectRoot: "/workspace", name: "session s1",
  created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z", messageCount: 1, firstMessage: "question for s1",
};
const transcript = {
  messages: [{ role: "user", content: "question for s1", timestamp: 1 }], entryIds: ["e1"], leafId: "e1", todoPhases: [], thinkingLevel: "off", model: null,
};

let locked = false;
/** While set, the session list does not answer. */
let listGate = null;
// The whole workspace is protected, so that the sidebar moves to the other one while locked.
const lockStatus = () => ({
  configured: true, unlocked: !locked, autoLockMinutes: null, remainingMs: null,
  ids: ["s1"], sessions: [], workspaces: locked ? [] : ["/workspace"], working: 0, waiting: 0,
});
const projects = () => (locked ? ["/other"] : ["/workspace", "/other"]).map((path) => ({ path, hostId: "local" }));

async function fetchStub(url, init = {}) {
  const method = (init.method ?? "GET").toUpperCase();
  const u = new URL(String(url), "https://omp.test");
  if (u.pathname === "/api/lock") {
    if (method === "POST") locked = JSON.parse(init.body).op === "lock";
    return Response.json(lockStatus());
  }
  if (u.pathname === "/api/sessions") {
    await listGate?.promise;
    return Response.json({ sessions: locked ? [] : [SESSION], runningSessionIds: [], runningSessions: [], pinnedSessionIds: [], lock: lockStatus() });
  }
  if (u.pathname === "/api/projects") {
    await listGate?.promise;
    return Response.json({ projects: projects(), lock: lockStatus() });
  }
  if (u.pathname === "/api/hosts") {
    return Response.json({ hosts: [{ id: "local", label: "This machine", status: "online", ompVersion: "18.4.4", ompwebVersion: "0.9.0", platform: "linux", lastSeenAt: null, hostVersion: 2, serverVersion: 2, serverPlatform: "linux", daemonManaged: false }], pools: [] });
  }
  if (u.pathname === "/api/worktrees") return Response.json({ isGit: false, isTopLevel: false, worktrees: [] });
  if (u.pathname.startsWith("/api/git/")) return Response.json(u.pathname.endsWith("/status") ? { isGitRepository: false, repositoryRoot: null, files: [] } : { supported: false });
  if (u.pathname.startsWith("/api/sessions/s1")) {
    if (locked) return Response.json({ code: "session_locked" }, { status: 423 });
    if (u.pathname.endsWith("/state")) return Response.json({ running: false, state: {}, outboxScope: "test-scope" });
    if (u.pathname.endsWith("/subagents")) return Response.json({ subagents: [] });
    if (u.pathname.endsWith("/context")) return Response.json({ context: transcript, sessionId: "s1", leafId: "e1" });
    return Response.json({ sessionId: "s1", filePath: "/f.jsonl", tree: [], leafId: "e1", context: transcript });
  }
  if (u.pathname === "/api/models") return Response.json({ models: {}, modelList: [], defaultModel: null });
  if (u.pathname.startsWith("/api/agent/")) return Response.json({ running: false, state: {} });
  return Response.json({}, { status: 404 });
}

const overrides = [
  [globalThis, "SharedWorker", { value: FakeSharedWorker }],
  [globalThis, "fetch", { value: fetchStub }],
  [globalThis, "ResizeObserver", { value: class { observe() {} disconnect() {} } }],
  [globalThis, "CSS", { value: globalThis.CSS ?? { escape: (value) => value } }],
  [window.HTMLElement.prototype, "scrollIntoView", { value() {} }],
  [document, "fonts", { value: new window.EventTarget() }],
  [window, "matchMedia", { value: (media) => Object.assign(new window.EventTarget(), { matches: false, media }) }],
].map(([target, key, replacement]) => ({ target, key, replacement, original: Object.getOwnPropertyDescriptor(target, key) }));

const { AppShell } = await import("./AppShell.tsx");
const { lockNow, lockRequest, resetLockStoreForTests } = await import("../lib/lock-store.ts");

const settle = (ms = 250) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

beforeEach(() => {
  globalThis.indexedDB = fakeIndexedDB();
  for (const { target, key, replacement } of overrides) Object.defineProperty(target, key, { configurable: true, ...replacement });
});
afterEach(async () => {
  await act(async () => { cleanup(); });
  resetLockStoreForTests();
  for (const { target, key, original } of overrides) {
    if (original) Object.defineProperty(target, key, original);
    else delete target[key];
  }
  window.history.replaceState(null, "", "/");
  globalThis.indexedDB = undefined;
  localStorage.clear();
  sessionStorage.clear();
});

test("the session a lock closed is open again after the unlock, also when its worktree is gone", async () => {
  window.history.replaceState(null, "", "?session=s1&host=local");
  const view = render(React.createElement(AppShell, { appName: "ompweb" }));
  await settle(500);
  const shown = () => within(view.container).queryAllByText("question for s1").length > 0;
  assert.ok(shown(), "the transcript is on screen");

  await act(async () => { lockNow(); });
  await settle();
  assert.equal(shown(), false);
  assert.equal(window.location.search, "");

  // The sidebar reports the reopened session's folder before the list is back.
  let release;
  listGate = { promise: new Promise((resolve) => { release = resolve; }) };
  await act(async () => { await lockRequest({ op: "unlock", pin: "1234" }); });
  await settle();
  listGate = null;
  await act(async () => { release(); });
  await settle(500);

  assert.equal(window.location.search, "?session=s1&host=local");
  assert.ok(shown());
});
