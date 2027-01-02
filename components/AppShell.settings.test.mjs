import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { fakeIndexedDB } from "../tests/fake-indexeddb.mjs";
import React from "react";
const { act, cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react/pure.js");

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
const text = (value) => ({ type: "text", text: value });
const call = (id) => ({ type: "toolCall", toolCallId: id, toolName: "bash", input: { command: `run ${id}` } });
const toolResult = (id) => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [text("ok")], isError: false });
const assistant = (content, timestamp, stopReason) => ({ role: "assistant", provider: "p", model: "one", content, timestamp, stopReason });
/** A transcript of `messages`, as both session routes answer with it. */
const viewOf = (messages, todoPhases = []) => ({ messages, entryIds: messages.map((_, i) => `e${i + 1}`), leafId: `e${messages.length}`, todoPhases, thinkingLevel: "off", model: null });
const question = { role: "user", content: "question for s1", timestamp: Date.now() - 60_000 };
/** One finished turn: a comment and a step behind its header, then the answer. */
const finishedTurn = () => [
  question,
  assistant([text("a comment on the way"), call("a")], Date.now() - 59_000, "toolUse"),
  toolResult("a"),
  assistant([text("the answer for s1")], Date.now() - 40_000, "stop"),
];
/** The same turn while its step still runs. */
const runningTurn = () => finishedTurn().slice(0, 3);
let transcript = viewOf([question]);
/** What `/api/sessions/s1/subagents` answers (on-disk history). */
let subagentsAnswer = [];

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
  if (method === "GET" && u.pathname === "/api/jobs") return Response.json({ jobs: [], wakeups: [], wakeupsPaused: false, serverTimeZone: "UTC", now: Date.now() });
  if (method === "GET" && u.pathname === "/api/hosts") {
    return Response.json({ hosts: [{ id: "local", label: "This machine", status: "online", ompVersion: "18.4.4", ompwebVersion: "0.9.0", platform: "linux", lastSeenAt: null, hostVersion: 2, serverVersion: 2, serverPlatform: "linux", daemonManaged: false }], pools: [] });
  }
  if (method === "GET" && u.pathname === "/api/worktrees") return Response.json({ isGit: false, isTopLevel: false, worktrees: [] });
  if (method === "GET" && u.pathname.startsWith("/api/git/")) return Response.json(u.pathname.endsWith("/status") ? { isGitRepository: false, repositoryRoot: null, files: [] } : { supported: false });
  if (u.pathname === "/api/sessions/s1/state") return Response.json({ running: false, state: {}, outboxScope: "test-scope" });
  if (u.pathname === "/api/sessions/s1/subagents") return Response.json({ subagents: subagentsAnswer });
  if (u.pathname === "/api/sessions/s1/context") {
    // A catch-up read (a run elsewhere, a file that changed) answers with one replacement page.
    if (u.searchParams.has("sync")) {
      return Response.json({ sessionId: "s1", mode: "replace", baseEntryId: null, context: transcript, cursor: { firstEntryId: transcript.entryIds[0] ?? null, lastEntryId: transcript.entryIds.at(-1) ?? null }, hasMore: false, leafId: transcript.leafId, live: null });
    }
    return Response.json({ context: transcript, sessionId: "s1", leafId: transcript.leafId });
  }
  if (method === "GET" && u.pathname === "/api/sessions/s1") return Response.json({ sessionId: "s1", filePath: "/f.jsonl", tree: [], leafId: transcript.leafId, context: transcript });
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
const { publishSessionsChanged } = await import("../lib/session-change-bus.ts");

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
  transcript = viewOf([question]);
  subagentsAnswer = [];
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
/** Picks an option of a themed select, as a pointer does. */
const choose = async (select, name) => {
  fireEvent.click(select);
  const list = await waitFor(() => within(document.body).getByRole("listbox"));
  const option = within(list).getByRole("option", { name, exact: true });
  fireEvent.pointerDown(option, { pointerType: "mouse" });
  fireEvent.click(option);
  await settle();
};
const chat = (view) => view.container.querySelector('#main-content [role="log"]');
const turnHeader = (view) => chat(view).querySelector("[data-turn-header]");
const activityRows = (view) => chat(view).querySelectorAll("[data-activity-row]").length;
const statusRow = (view) => chat(view).querySelector("[data-status-row]");
const statusToggle = (view) => statusRow(view)?.querySelector("button.chat-status-toggle") ?? null;
/** The top bar's one process-details control, whatever it offers now. */
const processButton = (view) => view.container.querySelector('.shell-topbar-overflow button[aria-label="Minimize process details"], .shell-topbar-overflow button[aria-label="Show process details"]');
/** The session file changed on disk: the open chat re-reads it. */
const reread = async () => {
  await act(async () => { publishSessionsChanged(["s1"]); });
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

test("the Scheduled page lies over the chat beside the sidebar, names itself in the URL and closes on Escape", async () => {
  const view = await mount();
  const before = parts(view);
  await click(view, ".sidebar-scheduled-row");
  await waitFor(() => assert.ok(view.container.querySelector(".scheduled-page"), "the page is open"));
  assert.equal(before.sidebar.style.display, "flex");
  assert.ok(before.transcript.closest("[inert]"), "the covered chat takes no input");
  assert.equal(new URLSearchParams(window.location.search).get("view"), "scheduled");
  assert.equal(new URLSearchParams(window.location.search).get("session"), "s1");

  await act(async () => { fireEvent.keyDown(document.body, { key: "Escape" }); });
  await settle();
  assert.equal(view.container.querySelector(".scheduled-page"), null);
  assert.ok(parts(view).transcript === before.transcript, "the chat stayed mounted");
  assert.equal(before.transcript.closest("[inert]"), null);
  assert.equal(window.location.search, "?session=s1&host=local");
});

test("a reload with the page in the URL keeps it over the restored session, and Settings takes its place", async () => {
  window.history.replaceState(null, "", "?session=s1&host=local&view=scheduled");
  const view = await mount();
  await waitFor(() => assert.ok(view.container.querySelector(".scheduled-page")));
  await click(view, ".sidebar-settings-row");
  assert.equal(view.container.querySelector(".scheduled-page"), null);
  assert.ok(parts(view).settings);
  assert.equal(new URLSearchParams(window.location.search).get("view"), null);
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

// ---- Process details ----------------------------------------------------------------

test("the top bar's process-details button sits after Full history, switches every chat between minimized and shown, and remembers", async () => {
  transcript = viewOf(finishedTurn());
  const view = await mount();
  const button = () => processButton(view);
  assert.match(chat(view).textContent, /the answer for s1/);
  assert.equal(button().previousElementSibling.getAttribute("aria-label"), "Full history");
  // Auto: a finished turn is closed to its answer.
  assert.equal(turnHeader(view).getAttribute("aria-expanded"), "false");
  assert.equal(button().getAttribute("aria-pressed"), "false");
  assert.equal(button().title, "Minimize process details");
  assert.equal(localStorage.getItem("omp-web:process-details"), null, "nothing is stored until the owner chooses");
  // Opened by hand, then minimized from the top bar: the hand-opened turn follows the new choice.
  await click(view, "[data-turn-header]");
  assert.equal(turnHeader(view).getAttribute("aria-expanded"), "true");
  await click(view, '.shell-topbar-overflow button[aria-label="Minimize process details"]');
  assert.equal(button().getAttribute("aria-pressed"), "true");
  assert.equal(button().title, "Show process details");
  assert.equal(localStorage.getItem("omp-web:process-details"), "minimized");
  assert.equal(turnHeader(view).getAttribute("aria-expanded"), "false");
  // Shown: every turn opens, whatever was clicked before.
  await click(view, '.shell-topbar-overflow button[aria-label="Show process details"]');
  assert.equal(localStorage.getItem("omp-web:process-details"), "shown");
  assert.equal(button().getAttribute("aria-pressed"), "false");
  assert.equal(turnHeader(view).getAttribute("aria-expanded"), "true");
  const opened = chat(view).textContent;
  assert.match(opened, /a comment on the way/);
});

test("the old keep-agent-comments switch reads as always shown until a new choice is stored, which retires it", async () => {
  transcript = viewOf(finishedTurn());
  localStorage.setItem("omp-web:keep-agent-comments", "true");
  const view = await mount();
  assert.equal(turnHeader(view).getAttribute("aria-expanded"), "true", "its true meant shown");
  assert.equal(processButton(view).title, "Minimize process details");
  await click(view, ".sidebar-settings-row");
  const select = within(view.container).getByRole("combobox", { name: "Process details" });
  assert.equal(select.textContent, "Always shown");
  assert.equal(localStorage.getItem("omp-web:process-details"), null, "a choice is stored only when made");
  await choose(select, "Always minimized");
  assert.equal(localStorage.getItem("omp-web:process-details"), "minimized");
  assert.equal(localStorage.getItem("omp-web:keep-agent-comments"), null, "the old switch is retired");
  await click(view, ".settings-back");
  assert.equal(turnHeader(view).getAttribute("aria-expanded"), "false");
});

test("under auto a running turn shows its comment and its step; closed from its status row, it stays closed when the run ends, until the preference changes", { timeout: 30_000 }, async () => {
  transcript = viewOf(runningTurn());
  const view = await mount();
  assert.equal(turnHeader(view), null, "no turn has finished");
  assert.equal(activityRows(view), 1, "the running turn's step is one activity row");
  const toggle = statusToggle(view);
  assert.ok(toggle, "the steps and time are a button once there is a step");
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(toggle.title, "Collapse process details");
  assert.match(statusRow(view).textContent, /1 step/);
  await click(view, ".chat-status-toggle");
  assert.equal(activityRows(view), 0, "closed from its status row");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(toggle.title, "Expand process details");
  assert.equal(localStorage.getItem("omp-web:process-details"), null, "a per-turn choice is not the preference");
  // The run ends: the choice made on the running turn carries over to the finished one.
  transcript = viewOf(finishedTurn());
  await reread();
  assert.equal(statusRow(view) === null, true, "the run is over");
  assert.match(chat(view).textContent, /the answer for s1/);
  assert.equal(turnHeader(view).getAttribute("aria-expanded"), "false", "still closed by the reader's choice");
  // Shown from the top bar clears that choice: the turn follows the preference.
  await click(view, '.shell-topbar-overflow button[aria-label="Minimize process details"]');
  assert.equal(turnHeader(view).getAttribute("aria-expanded"), "false", "minimized");
  await click(view, '.shell-topbar-overflow button[aria-label="Show process details"]');
  assert.equal(turnHeader(view).getAttribute("aria-expanded"), "true", "shown");
  await act(async () => { cleanup(); });

  // Minimized: the running turn is closed to its newest text, and opens from its status row.
  localStorage.setItem("omp-web:process-details", "minimized");
  transcript = viewOf(runningTurn());
  const minimized = await mount();
  assert.equal(activityRows(minimized), 0);
  assert.match(chat(minimized).textContent, /a comment on the way/, "the newest agent text stays");
  assert.doesNotMatch(chat(minimized).textContent, /run a/, "its step does not");
  assert.equal(statusToggle(minimized).getAttribute("aria-expanded"), "false");
  assert.equal(statusToggle(minimized).title, "Expand process details");
  await click(minimized, ".chat-status-toggle");
  assert.equal(activityRows(minimized), 1);
  transcript = viewOf(finishedTurn());
  await reread();
  assert.equal(turnHeader(minimized).getAttribute("aria-expanded"), "true", "the reader's choice outlasts the run, under minimized");
  await act(async () => { cleanup(); });

  // With no choice made, the run ends as the preference says: closed under auto, open under shown.
  for (const [stored, expected] of [[null, "false"], ["shown", "true"]]) {
    if (stored) localStorage.setItem("omp-web:process-details", stored);
    else localStorage.removeItem("omp-web:process-details");
    transcript = viewOf(runningTurn());
    const run = await mount();
    assert.equal(activityRows(run), 1, "the running turn is open");
    assert.equal(statusToggle(run).getAttribute("aria-expanded"), "true");
    transcript = viewOf(finishedTurn());
    await reread();
    assert.equal(turnHeader(run).getAttribute("aria-expanded"), expected, stored ?? "auto");
    await act(async () => { cleanup(); });
  }
});

// ---- The work row's in-chat popover ----------------------------------------------------------------

test("the work row opens and closes the in-chat popover on a desktop and never opens the right panel", async () => {
  transcript = viewOf([question], [{ name: "Build", tasks: [{ content: "task one", status: "in_progress" }] }]);
  const view = await mount();
  const row = () => view.container.querySelector("button.work-row-button");
  const popover = () => view.container.querySelector(".work-popover");
  assert.ok(row(), "the work row sits above the composer");
  assert.equal(row().getAttribute("aria-controls"), "work-popover");
  assert.equal(row().getAttribute("aria-expanded"), "false");
  assert.equal(row().getAttribute("aria-haspopup"), null, "not a dialog");

  await click(view, "button.work-row-button");
  assert.ok(popover(), "the in-chat popover opens");
  assert.equal(popover().id, "work-popover");
  assert.equal(row().getAttribute("aria-expanded"), "true");
  assert.equal(view.container.querySelector(".shell-panel-opener").getAttribute("aria-expanded"), "false", "the right panel stays closed");
  assert.equal(view.container.querySelector(".right-panel-container"), null, "no right panel was opened");
  const anchor = popover().closest(".work-popover-anchor");
  assert.equal(anchor.parentElement, row().closest(".relative"), "mounted next to the row in the composer wrapper");
  assert.ok(row().closest('[style*="overflow-y: auto"]'), "the row sits in the composer's scrolling panels box");
  assert.equal(popover().closest('[style*="overflow-y: auto"]'), null, "the popover is outside that clipping box");

  await click(view, "button.work-row-button");
  assert.equal(popover(), null, "a second click closes it");
  assert.equal(row().getAttribute("aria-expanded"), "false");

  await click(view, "button.work-row-button");
  await click(view, ".work-popover-close");
  assert.equal(popover(), null);
  assert.equal(document.activeElement, row(), "closing with the close button puts focus back on the row");

  await click(view, "button.work-row-button");
  row().focus();
  const reached = [];
  const listener = (event) => reached.push(event.key);
  window.addEventListener("keydown", listener);
  try {
    await act(async () => { fireEvent.keyDown(row(), { key: "Escape" }); });
  } finally {
    window.removeEventListener("keydown", listener);
  }
  assert.equal(popover(), null, "Escape on the row closes it");
  assert.equal(document.activeElement, row());
  assert.deepEqual(reached, [], "that Escape never reaches a window key listener");
});

test("on a phone the work popover closes with the browser's Back", async () => {
  phone = true;
  transcript = viewOf([question], [{ name: "Build", tasks: [{ content: "task one", status: "in_progress" }] }]);
  const view = await mount();
  await click(view, "button.work-row-button");
  assert.ok(view.container.querySelector(".work-popover"), "the popover opens on a phone too");
  await act(async () => { await sleep(100); });
  await act(async () => { window.history.back(); await sleep(250); });
  assert.equal(view.container.querySelector(".work-popover"), null, "Back closes it");
});

// ---- The right panel's Activity tab on a phone -------------------------------------------------------

test("on a phone the Activity tab is first in the right panel and opens the same work body", async () => {
  phone = true;
  transcript = viewOf([question], [{ name: "Build", tasks: [{ content: "task one", status: "in_progress" }] }]);
  const view = await mount();
  await click(view, ".shell-panel-opener");
  await waitFor(() => assert.ok(view.container.querySelector(".right-panel-container")));
  const panel = view.container.querySelector(".right-panel-container");
  const tabs = within(panel).getAllByRole("tab");
  assert.equal(tabs[0].getAttribute("data-tab-id"), "activity", "first in the row, before Notifications");
  assert.equal(tabs[1].getAttribute("data-tab-id"), "notifications");
  assert.equal(tabs[0].getAttribute("aria-selected"), "false", "never opens by itself");
  await click(view, '[data-tab-id="activity"]');
  assert.equal(view.container.querySelector('[data-tab-id="activity"]').getAttribute("aria-selected"), "true");
  const body = view.container.querySelector("#workspace-file-panel-activity");
  assert.equal(body.style.display, "flex");
  assert.match(body.textContent, /task one/, "the chat portals the same body into the tab");
});

test("a phone Activity tab stays selected when the viewport crosses to desktop and back", async () => {
  let width = 400;
  const queries = new Map();
  const matches = (query) => {
    const match = /\(max-width:\s*(\d+)px\)/.exec(query);
    return match ? width <= Number(match[1]) : false;
  };
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query) => {
      if (!queries.has(query)) queries.set(query, { matches: matches(query), listeners: new Set() });
      const entry = queries.get(query);
      return {
        get matches() { return matches(query); },
        media: query,
        addEventListener: (_type, listener) => { entry.listeners.add(listener); },
        removeEventListener: (_type, listener) => { entry.listeners.delete(listener); },
      };
    },
  });
  const resize = (next) => {
    width = next;
    for (const [query, entry] of queries) {
      const value = matches(query);
      if (value === entry.matches) continue;
      entry.matches = value;
      for (const listener of entry.listeners) listener({ matches: value, media: query });
    }
  };
  transcript = viewOf([question], [{ name: "Build", tasks: [{ content: "task one", status: "in_progress" }] }]);
  const view = await mount();
  await click(view, ".shell-panel-opener");
  await click(view, '[data-tab-id="activity"]');
  assert.equal(view.container.querySelector('[data-tab-id="activity"]').getAttribute("aria-selected"), "true");

  await act(async () => { resize(1200); });
  await settle();
  const desktopActivity = view.container.querySelector('[data-tab-id="activity"]');
  assert.equal(desktopActivity.getAttribute("aria-selected"), "true", "still selected on desktop");
  assert.equal(view.container.querySelector(".right-panel-container").classList.contains("right-panel-open"), true);

  await act(async () => { resize(400); });
  await settle();
  assert.equal(view.container.querySelector('[data-tab-id="activity"]').getAttribute("aria-selected"), "true", "still selected back on a phone");
});

test("on a phone, opening a subagent from the Activity tab closes the right panel", async () => {
  phone = true;
  subagentsAnswer = [{ id: "sub1", agent: "explore", status: "completed", index: 0, transcriptAvailable: true }];
  const view = await mount();
  await click(view, ".shell-panel-opener");
  const panel = await waitFor(() => {
    const node = view.container.querySelector(".right-panel-container");
    assert.ok(node);
    return node;
  });
  assert.equal(panel.classList.contains("right-panel-open"), true);
  await click(view, '[data-tab-id="activity"]');
  const body = await waitFor(() => {
    const node = view.container.querySelector("#workspace-file-panel-activity .work-body");
    assert.ok(node, "the work body is portalled into the Activity tab");
    return node;
  });
  const fold = within(body).getByRole("button", { name: "1 subagent finished" });
  await act(async () => { fireEvent.click(fold); });
  await click(view, ".work-finished-row");
  assert.equal(view.container.querySelector(".right-panel-container").classList.contains("right-panel-closed"), true, "the panel closes so the subagent's chat is visible");
  assert.equal(view.container.querySelector(".shell-panel-opener").getAttribute("aria-expanded"), "false");
});
