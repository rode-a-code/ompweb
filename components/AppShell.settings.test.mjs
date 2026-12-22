import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { fakeIndexedDB } from "../tests/fake-indexeddb.mjs";
import React from "react";
const { act, cleanup, fireEvent, render } = await import("@testing-library/react/pure.js");

// Full-page Settings lies over the workspace: the sidebar and the chat stay
// mounted behind it, so closing it reloads neither, and Back closes it. These
// tests mount the real AppShell against a fake server.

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

const session = {
  id: "s1", path: "", cwd: "/workspace", projectRoot: "/workspace", name: "session s1",
  created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z", messageCount: 1, firstMessage: "question for s1",
};
const transcript = {
  messages: [{ role: "user", content: "question for s1", timestamp: 1 }], entryIds: ["e1"], leafId: "e1", todoPhases: [], thinkingLevel: "off", model: null,
};

/** Every request, as "METHOD /path", in order. */
const requests = [];

async function fetchStub(url, init = {}) {
  const method = (init.method ?? "GET").toUpperCase();
  const u = new URL(String(url), "https://omp.test");
  requests.push(`${method} ${u.pathname}`);
  if (method === "GET" && u.pathname === "/api/sessions") return Response.json({ sessions: [session], runningSessionIds: [], runningSessions: [], pinnedSessionIds: [] });
  if (method === "GET" && u.pathname === "/api/projects") {
    const projects = await projectsAnswer;
    if (!projects) return Response.json({ error: "not yet" }, { status: 503 });
    return Response.json({ projects });
  }
  if (method === "GET" && u.pathname === "/api/hosts") {
    return Response.json({ hosts: [{ id: "local", label: "This machine", status: "online", ompVersion: "18.4.4", ompwebVersion: "0.9.0", platform: "linux", lastSeenAt: null, hostVersion: 2, serverVersion: 2, serverPlatform: "linux", daemonManaged: false }], pools: [] });
  }
  if (method === "GET" && u.pathname === "/api/worktrees") return Response.json({ isGit: false, isTopLevel: false, worktrees: [] });
  if (method === "GET" && u.pathname.startsWith("/api/git/")) return Response.json(u.pathname.endsWith("/status") ? { isGitRepository: false, repositoryRoot: null, files: [] } : { supported: false });
  if (u.pathname === "/api/sessions/s1/state") return Response.json({ running: false, state: {}, outboxScope: "test-scope" });
  if (u.pathname === "/api/sessions/s1/subagents") return Response.json({ subagents: [] });
  if (u.pathname === "/api/sessions/s1/context") return Response.json({ context: transcript, sessionId: "s1", leafId: "e1" });
  if (method === "GET" && u.pathname === "/api/sessions/s1") return Response.json({ sessionId: "s1", filePath: "/f.jsonl", tree: [], leafId: "e1", context: transcript });
  if (u.pathname === "/api/models") return Response.json({ models: {}, modelList: [], defaultModel: null });
  if (u.pathname.startsWith("/api/agent/")) return method === "POST" ? Response.json({ success: true, data: {} }) : Response.json({ running: false, state: {} });
  return Response.json({}, { status: 404 });
}

const WORKSPACES = [{ path: "/workspace", hostId: "local" }];
/** What /api/projects answers; a pending promise is a server still collecting the workspaces, null one not connected yet. */
let projectsAnswer = WORKSPACES;
let phone = false;
const overrides = [
  [globalThis, "SharedWorker", { value: FakeSharedWorker }],
  [globalThis, "fetch", { value: fetchStub }],
  [globalThis, "ResizeObserver", { value: class { observe() {} disconnect() {} } }],
  [globalThis, "CSS", { value: globalThis.CSS ?? { escape: (value) => value } }],
  [window.HTMLElement.prototype, "scrollIntoView", { value() {} }],
  [document, "fonts", { value: new window.EventTarget() }],
  [window, "matchMedia", { value: (media) => Object.assign(new window.EventTarget(), { matches: phone && media.includes("max-width"), media }) }],
].map(([target, key, replacement]) => ({ target, key, replacement, original: Object.getOwnPropertyDescriptor(target, key) }));

const { AppShell } = await import("./AppShell.tsx");

// The root layout installs this bridge; the sidebar history listens to it.
const bridge = (event) => window.dispatchEvent(new window.CustomEvent("omp:sidebar-popstate", { detail: event }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function settle(ms = 250) {
  await act(async () => { await sleep(ms); });
}

beforeEach(() => {
  phone = false;
  projectsAnswer = WORKSPACES;
  requests.length = 0;
  globalThis.indexedDB = fakeIndexedDB();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "?session=s1&host=local");
  window.addEventListener("popstate", bridge);
  for (const { target, key, replacement } of overrides) Object.defineProperty(target, key, { configurable: true, ...replacement });
});
afterEach(async () => {
  await act(async () => { cleanup(); });
  window.removeEventListener("popstate", bridge);
  for (const { target, key, original } of overrides) {
    if (original) Object.defineProperty(target, key, original);
    else delete target[key];
  }
  window.history.replaceState(null, "", "/");
  globalThis.indexedDB = undefined;
  localStorage.clear();
  sessionStorage.clear();
});

const mount = async () => {
  const view = render(React.createElement(AppShell, { appName: "ompweb" }));
  await settle();
  return view;
};
const parts = (view) => ({
  sidebar: view.container.querySelector("#workspace-sidebar"),
  transcript: view.container.querySelector('#main-content [role="log"]'),
  settings: view.container.querySelector(".settings-view"),
});
const click = async (view, selector) => {
  await act(async () => { fireEvent.click(view.container.querySelector(selector)); });
  await settle();
};
const transcriptRequests = () => requests.filter((request) => /^GET \/api\/sessions\/s1(\/context)?$/.test(request)).length;
const listRequests = () => requests.filter((request) => request === "GET /api/sessions").length;

test("a Settings round trip keeps the sidebar and transcript and requests no transcript again", async () => {
  const view = await mount();
  const before = parts(view);
  assert.match(before.transcript.textContent, /question for s1/);
  const loads = transcriptRequests();
  assert.ok(loads > 0);
  const lists = listRequests();

  await click(view, ".sidebar-settings-row");
  let now = parts(view);
  assert.ok(now.settings, "Settings is open");
  assert.ok(now.sidebar === before.sidebar && now.transcript === before.transcript, "both stay mounted");
  assert.equal(now.sidebar.style.display, "none");
  assert.ok(now.transcript.closest("[inert]"), "the covered chat takes no input");

  await click(view, ".settings-back");
  now = parts(view);
  assert.equal(now.settings, null);
  assert.ok(now.sidebar === before.sidebar && now.transcript === before.transcript, "the same nodes come back");
  assert.equal(now.sidebar.style.display, "flex");
  assert.equal(now.transcript.closest("[inert]"), null);
  assert.equal(transcriptRequests(), loads, "no transcript was requested again");
  assert.equal(listRequests(), lists + 1, "the lists are revalidated once");
  assert.equal(window.history.state?.__ompSidebarHistory?.entry, "base", "the in-app close used up Settings' history step");
});

test("Back closes Settings and stays on the conversation", async () => {
  const view = await mount();
  const before = parts(view);
  const loads = transcriptRequests();
  await click(view, ".sidebar-settings-row");
  await act(async () => { window.history.back(); await sleep(250); });
  const now = parts(view);
  assert.equal(now.settings, null);
  assert.ok(now.transcript === before.transcript);
  assert.equal(window.location.search, "?session=s1&host=local");
  assert.equal(transcriptRequests(), loads);
});

test("on a phone, closing Settings opened from the drawer lands on the open conversation", async () => {
  phone = true;
  const view = await mount();
  await click(view, '#main-content [aria-controls="workspace-sidebar"]');
  assert.ok(parts(view).sidebar.classList.contains("sidebar-open"));
  await click(view, ".sidebar-settings-row");
  await click(view, ".settings-back");
  assert.ok(parts(view).sidebar.classList.contains("sidebar-closed"));
});

test("Get Started waits for the workspaces and shows only when there are none", async () => {
  window.history.replaceState(null, "", "/");
  for (const [projects, expected] of [[[], /Get Started/], [WORKSPACES, /What should we work on/]]) {
    const { promise, resolve } = Promise.withResolvers();
    projectsAnswer = promise;
    const view = await mount();
    const main = () => view.container.querySelector("#main-content").textContent;
    assert.doesNotMatch(main(), /Get Started/, "still loading");
    resolve(projects);
    await settle();
    assert.match(main(), expected);
    await act(async () => { cleanup(); });
    globalThis.indexedDB = fakeIndexedDB();
  }
});

test("workspaces the server cannot list yet are asked for again, without Get Started in between", async () => {
  window.history.replaceState(null, "", "/");
  projectsAnswer = null;
  const view = await mount();
  const main = () => view.container.querySelector("#main-content").textContent;
  assert.doesNotMatch(main(), /Get Started/);
  projectsAnswer = WORKSPACES;
  await settle(3_300);
  assert.match(main(), /What should we work on/);
});
