import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import React from "react";
const { act, cleanup, render, within } = await import("@testing-library/react/pure.js");

// The installed app (display-mode: standalone) reopens the session it last
// showed when started without one; a browser tab keeps opening the empty
// start screen. These tests mount the real AppShell against a fake server.

class FakeSharedWorker {
  constructor() {
    this.port = {
      onmessage: null,
      start() {},
      postMessage: (message) => {
        if (message.op === "cmd") {
          queueMicrotask(() => this.port.onmessage?.({ data: { cmd: message.n, recvAt: null, repliedAt: null, attempts: 1, deduped: false, behindBytes: 0, status: 200, body: { success: true, data: {} } } }));
        }
      },
    };
  }
}

const KEY = "ompweb.lastOpenedSession";
const sessions = ["s1", "s2"].map((id) => ({
  id, path: "", cwd: "/workspace", projectRoot: "/workspace", name: `session ${id}`,
  created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z", messageCount: 1, firstMessage: `question for ${id}`,
}));

async function fetchStub(url, init = {}) {
  const method = (init.method ?? "GET").toUpperCase();
  const u = new URL(String(url), "https://omp.test");
  let m;
  if (method === "GET" && u.pathname === "/api/sessions") return Response.json({ sessions, runningSessionIds: [], runningSessions: [], pinnedSessionIds: [] });
  if (method === "GET" && u.pathname === "/api/projects") return Response.json({ projects: [{ path: "/workspace", hostId: "local" }] });
  if (method === "GET" && u.pathname === "/api/hosts") {
    return Response.json({ hosts: [{ id: "local", label: "This machine", status: "online", ompVersion: "18.4.4", ompwebVersion: "0.9.0", platform: "linux", lastSeenAt: null, hostVersion: 2, serverVersion: 2, serverPlatform: "linux", daemonManaged: false }], pools: [] });
  }
  if (method === "GET" && u.pathname === "/api/worktrees") return Response.json({ isGit: false, isTopLevel: false, worktrees: [] });
  if (method === "GET" && u.pathname.startsWith("/api/git/")) return Response.json(u.pathname.endsWith("/status") ? { isGitRepository: false, repositoryRoot: null, files: [] } : { supported: false });
  if ((m = u.pathname.match(/^\/api\/sessions\/([^/]+)\/state$/))) return Response.json({ running: false, state: {}, outboxScope: "test-scope" });
  if (/^\/api\/sessions\/[^/]+\/subagents/.test(u.pathname)) return Response.json({ subagents: [] });
  if ((m = u.pathname.match(/^\/api\/sessions\/([^/]+)\/context$/))) return Response.json({ context: transcript(m[1]), sessionId: m[1], leafId: "e1" });
  if ((m = u.pathname.match(/^\/api\/sessions\/([^/]+)$/)) && method === "GET") {
    const sid = decodeURIComponent(m[1]);
    if (!sessions.some((session) => session.id === sid)) return Response.json({}, { status: 404 });
    return Response.json({ sessionId: sid, filePath: "/f.jsonl", tree: [], leafId: "e1", context: transcript(sid) });
  }
  if (u.pathname === "/api/models") return Response.json({ models: {}, modelList: [], defaultModel: null });
  if (u.pathname.startsWith("/api/agent/")) return method === "POST" ? Response.json({ success: true, data: {} }) : Response.json({ running: false, state: {} });
  return Response.json({}, { status: 404 });
}
const transcript = (sid) => ({
  messages: [{ role: "user", content: `question for ${sid}`, timestamp: 1 }], entryIds: ["e1"], leafId: "e1", todoPhases: [], thinkingLevel: "off", model: null,
});

let standalone = false;
const overrides = [
  [globalThis, "SharedWorker", { value: FakeSharedWorker }],
  [globalThis, "fetch", { value: fetchStub }],
  [globalThis, "ResizeObserver", { value: class { observe() {} disconnect() {} } }],
  [globalThis, "CSS", { value: globalThis.CSS ?? { escape: (value) => value } }],
  [window.HTMLElement.prototype, "scrollIntoView", { value() {} }],
  [document, "fonts", { value: new window.EventTarget() }],
  [window, "matchMedia", { value: (media) => Object.assign(new window.EventTarget(), { matches: standalone && media === "(display-mode: standalone)", media }) }],
].map(([target, key, replacement]) => ({ target, key, replacement, original: Object.getOwnPropertyDescriptor(target, key) }));

const { AppShell } = await import("./AppShell.tsx");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function settle(ms = 250) {
  await act(async () => { await sleep(ms); });
}

beforeEach(() => {
  standalone = false;
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  for (const { target, key, replacement } of overrides) Object.defineProperty(target, key, { configurable: true, ...replacement });
});
afterEach(async () => {
  await act(async () => { cleanup(); });
  for (const { target, key, original } of overrides) {
    if (original) Object.defineProperty(target, key, original);
    else delete target[key];
  }
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  sessionStorage.clear();
});

const mount = async (ms) => {
  const view = render(React.createElement(AppShell, { appName: "ompweb" }));
  await settle(ms);
  return view;
};
const remembered = () => JSON.parse(localStorage.getItem(KEY) ?? "null");

test("the installed app started without a session reopens the one it last showed", async () => {
  standalone = true;
  localStorage.setItem(KEY, JSON.stringify({ id: "s2", hostId: "local" }));
  const view = await mount();
  assert.equal(window.location.search, "?session=s2&host=local", "the address carries what a session link carries");
  assert.ok(within(view.container).queryAllByText("question for s2").length > 0, "the remembered session's transcript is on screen");
  assert.deepEqual(remembered(), { id: "s2", hostId: "local" });
});

test("a browser tab started without a session stays on the start screen", async () => {
  localStorage.setItem(KEY, JSON.stringify({ id: "s2", hostId: "local" }));
  const view = await mount();
  assert.equal(window.location.search, "");
  assert.equal(within(view.container).queryByText("question for s2"), null);
});

test("a session link wins over the remembered session in the installed app, and becomes the remembered one", async () => {
  standalone = true;
  localStorage.setItem(KEY, JSON.stringify({ id: "s2", hostId: "local" }));
  window.history.replaceState(null, "", "?session=s1&host=local");
  const view = await mount();
  assert.equal(window.location.search, "?session=s1&host=local");
  assert.ok(within(view.container).queryAllByText("question for s1").length > 0);
  assert.deepEqual(remembered(), { id: "s1", hostId: "local" });
});

test("a remembered session that no longer exists is forgotten once the restore gives up", { timeout: 30_000 }, async () => {
  standalone = true;
  localStorage.setItem(KEY, JSON.stringify({ id: "gone", hostId: "local" }));
  await mount(0);
  assert.equal(window.location.search, "?session=gone&host=local");
  // The restore retries the list for about 8 s before it declares the target missing.
  const deadline = Date.now() + 20_000;
  while (localStorage.getItem(KEY) !== null && Date.now() < deadline) await settle(250);
  assert.equal(localStorage.getItem(KEY), null);
});
