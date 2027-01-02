import "../../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import React from "react";

const { act, cleanup, fireEvent, render, screen, waitFor, within } = await import("@testing-library/react/pure.js");

const streams = [];
class FakeSharedWorker {
  constructor() {
    this.port = {
      onmessage: null,
      start() {},
      postMessage: (message) => {
        if (message.op === "open") streams.push((frame) => this.port.onmessage?.({ data: { id: message.id, type: "message", data: JSON.stringify(frame) } }));
      },
    };
  }
}

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const tomorrowAt = (hour) => {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(hour, 0, 0, 0);
  return date.getTime();
};
const todayAt = (hour) => new Date().setHours(hour, 0, 0, 0);

const job = (id, patch) => ({
  id, name: id, prompt: `prompt of ${id}`, schedule: { kind: "days", days: [0, 1, 2, 3, 4, 5, 6], time: "08:00" }, timeZone: zone, where: "new",
  hostId: "local", cwd: "/work/app", tells: "always", catchUp: true, maxMinutes: 15, maxCost: 1, createdAt: 0, updatedAt: 0, paused: false,
  anchorAt: 0, nextAt: tomorrowAt(8), sameSessionId: null, lastRun: null, activeRun: null, ...patch,
});
const run = (id, patch) => ({
  id, jobId: "brief", slotAt: todayAt(8), startedAt: todayAt(8), endedAt: todayAt(8) + 48_000, state: "worked", late: false, manual: false,
  begun: true, waiting: false, unchanged: false, stopped: false, result: "Nothing urgent", sessionId: `session-${id}`, hostId: "local", cost: 0.09, ...patch,
});

let data;
let sent;
let replies;
let failList;
async function fetchStub(url, init = {}) {
  const method = init.method ?? "GET";
  const { pathname } = new URL(url, "https://omp.test");
  if (method !== "GET") sent.push({ method, pathname, body: init.body ? JSON.parse(init.body) : undefined });
  const reply = replies.get(`${method} ${pathname}`);
  if (reply) return reply();
  if (method === "GET" && pathname === "/api/jobs") {
    return failList ? Response.json({ error: "down" }, { status: 500 }) : Response.json(structuredClone(data.overview));
  }
  if (method === "GET" && pathname === "/api/models") {
    return Response.json({ models: { "p:sonnet": "Sonnet" }, modelList: [{ id: "sonnet", name: "Sonnet", provider: "p" }], defaultModel: null, thinkingLevels: {} });
  }
  if (method === "GET" && pathname.startsWith("/api/jobs/")) {
    const id = pathname.split("/").at(-1);
    return Response.json({ job: data.overview.jobs.find((item) => item.id === id), runs: data.runs[id] ?? [] });
  }
  if (pathname.startsWith("/api/jobs")) return Response.json(method === "DELETE" ? { ok: true } : { job: data.overview.jobs[0] });
  if (pathname.endsWith("/wakeups")) return Response.json({ wakeups: [] });
  return Response.json({}, { status: 404 });
}

let mainWidth = 1200;
const overrides = [
  [globalThis, "SharedWorker", { value: FakeSharedWorker }],
  [globalThis, "fetch", { value: fetchStub }],
  [globalThis, "ResizeObserver", { value: class { observe() {} disconnect() {} } }],
  [window.HTMLElement.prototype, "scrollIntoView", { value() {} }],
  [window.HTMLElement.prototype, "clientWidth", { get: () => mainWidth }],
].map(([target, key, replacement]) => ({ target, key, replacement, original: Object.getOwnPropertyDescriptor(target, key) }));

const { ScheduledPage } = await import("./ScheduledPage.tsx");
const { applyLockFrame, resetLockStoreForTests } = await import("../../lib/lock-store.ts");

beforeEach(() => {
  mainWidth = 1200;
  streams.length = 0;
  sent = [];
  replies = new Map();
  failList = false;
  data = {
    overview: {
      jobs: [
        job("paused", { paused: true, nextAt: tomorrowAt(1) }),
        job("later", { nextAt: tomorrowAt(20), schedule: { kind: "every", minutes: 1440 }, tells: "changed", lastRun: run("l", { state: "failed" }) }),
        job("brief", { lastRun: run("b1") }),
      ],
      wakeups: [{ id: "w1", sessionId: "s9", sessionName: "Deploy watch", hostId: "local", dueAt: tomorrowAt(12), createdAt: 0, note: "Check the deploy" }],
      wakeupsPaused: false,
      serverTimeZone: zone,
      now: Date.now(),
    },
    runs: { brief: [run("b1"), run("b0", { startedAt: todayAt(6), endedAt: null, state: "skipped", sessionId: null, result: "ompweb was off", cost: null })] },
  };
  resetLockStoreForTests();
  localStorage.clear();
  for (const { target, key, replacement } of overrides) Object.defineProperty(target, key, { configurable: true, ...replacement });
});
afterEach(async () => {
  await act(async () => { cleanup(); });
  for (const { target, key, original } of overrides) {
    if (original) Object.defineProperty(target, key, original);
    else delete target[key];
  }
});

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

async function mount({ selected = null } = {}) {
  const calls = { closed: 0, opened: [] };
  const controller = React.createRef();
  function Harness() {
    const [chosen, setChosen] = React.useState(selected);
    return React.createElement(ScheduledPage, {
      selected: chosen,
      onSelect: setChosen,
      onClose: () => { calls.closed += 1; },
      controllerRef: controller,
      onOpenSession: (...args) => calls.opened.push(args),
      projects: [{ path: "/work/app", hostId: "local" }, { path: "/work/site", hostId: "local" }],
      currentWorkspace: { hostId: "local", cwd: "/work/site" },
      hosts: [{ id: "local", label: "This machine" }],
      isMobile: mainWidth < 900,
      sidebarOpen: true,
      onToggleSidebar: () => {},
    });
  }
  const view = render(React.createElement(Harness));
  await settle();
  return { view, calls, controller };
}

const rowNames = (view) => [...view.container.querySelectorAll(".scheduled-row-name")].map((element) => element.textContent);
const row = (view, name) => [...view.container.querySelectorAll(".scheduled-row")].find((element) => element.querySelector(".scheduled-row-name")?.textContent === name);
const details = (view) => view.container.querySelector(".scheduled-detail-pane");
const click = async (element) => {
  await act(async () => { fireEvent.click(element); });
  await settle();
};
const button = (name, scope = screen) => scope.getByRole("button", { name });
const type = (element, value) => act(async () => { fireEvent.change(element, { target: { value } }); });
const pressEscape = () => act(async () => { fireEvent.keyDown(document.body, { key: "Escape" }); });

test("rows are ordered and worded: next first, wake-ups among them, paused last and dimmed", async () => {
  const { view } = await mount();
  assert.deepEqual(rowNames(view), ["brief", "Deploy watch", "later", "paused"]);
  assert.match(row(view, "brief").textContent, /Every day at 08:00 · New session each time/);
  assert.match(row(view, "brief").textContent, /Next tomorrow 08:00/);
  assert.match(row(view, "brief").textContent, /Last run worked/);
  assert.match(row(view, "later").textContent, /Every 24 hours · Only tells you if it changed/);
  assert.match(row(view, "later").textContent, /Last run failed/);
  assert.match(row(view, "Deploy watch").textContent, /Once, set by the session itself · Wakes this session/);
  assert.match(row(view, "paused").textContent, /Paused by you/);
  assert.equal(row(view, "paused").dataset.idle, "true");
});

test("the first row is shown beside the list, with its facts and past runs; a run opens its session", async () => {
  const { view, calls } = await mount();
  const pane = details(view);
  assert.equal(row(view, "brief").getAttribute("aria-current"), "true");
  assert.match(pane.textContent, /prompt of brief/);
  assert.match(pane.textContent, /Default model/);
  assert.match(pane.textContent, /15 min or \$1\.00/);
  assert.match(pane.textContent, /Today 08:00 · worked · 48s · \$0\.09/);
  assert.match(pane.textContent, /Today 06:00 · skipped/);
  await click(button(/Nothing urgent/, within(pane)));
  assert.deepEqual(calls.opened, [["session-b1", "local"]]);
});

test("run now, stop with a second tap, pause and delete send their requests", async () => {
  const { view } = await mount();
  await click(button("Run now"));
  assert.deepEqual(sent.at(-1), { method: "POST", pathname: "/api/jobs/brief", body: { action: "run" } });

  data.overview.jobs[2].activeRun = run("b2", { state: "running", endedAt: null });
  await click(button("Pause"));
  assert.deepEqual(sent.at(-1), { method: "POST", pathname: "/api/jobs/brief", body: { action: "pause" } });
  assert.match(row(view, "brief").textContent, /Running now/);

  const before = sent.length;
  await click(button("Stop"));
  assert.equal(sent.length, before);
  await click(button("Tap again to stop"));
  assert.deepEqual(sent.at(-1).body, { action: "stop" });

  await click(button("More actions"));
  await click(screen.getByRole("menuitem", { name: "Delete" }));
  const dialog = screen.getByRole("dialog", { name: "Delete brief?" });
  await click(button("Delete", within(dialog)));
  assert.deepEqual(sent.at(-1), { method: "DELETE", pathname: "/api/jobs/brief", body: undefined });
});

test("a new job starts in the open workspace and is sent as the form reads", async () => {
  await mount();
  await click(button("New job"));
  replies.set("POST /api/jobs", () => Response.json({ job: job("made") }));
  await type(screen.getByLabelText("Name"), "Made");
  await type(screen.getByLabelText("What should it do?"), "Do it");
  await click(screen.getByRole("radio", { name: "Every few hours" }));
  await click(button("Create job"));
  assert.deepEqual(sent.at(-1).body, {
    name: "Made", prompt: "Do it", schedule: { kind: "every", minutes: 360 }, timeZone: zone, where: "new",
    hostId: "local", cwd: "/work/site", tells: "always", catchUp: true, maxMinutes: 30, maxCost: 2,
  });
  assert.equal(screen.queryByRole("form"), null);
});

test("a refused field says why under it: the form's own check and the server's", async () => {
  await mount();
  await click(button("New job"));
  await click(button("Create job"));
  assert.ok(screen.getByText("Give it a name of up to 80 characters, on one line."));
  assert.equal(sent.length, 0);

  await type(screen.getByLabelText("Name"), "Made");
  await type(screen.getByLabelText("What should it do?"), "Do it");
  await click(screen.getByRole("radio", { name: "Once" }));
  await type(screen.getByLabelText("Date"), "2001-01-01");
  await click(button("Create job"));
  assert.ok(screen.getByText("Choose a date and time in the future."));
  assert.equal(sent.length, 0);

  await click(screen.getByRole("radio", { name: "Every day" }));
  replies.set("POST /api/jobs", () => Response.json({ error: "no such folder", code: "invalid_job", field: "cwd" }, { status: 400 }));
  await click(button("Create job"));
  assert.ok(screen.getByText("That folder can't be used."));
});

test("editing keeps the job's zone and an untouched one-time instant", async () => {
  const at = tomorrowAt(9) + 30_000;
  data.overview.jobs = [job("one", { schedule: { kind: "once", at }, timeZone: "Pacific/Kiritimati" })];
  await mount();
  await click(button("Edit"));
  assert.ok(screen.getByRole("button", { name: "Use this device's time zone" }));
  await type(screen.getByLabelText("Name"), "Renamed");
  await click(button("Save"));
  const { method, pathname, body } = sent.at(-1);
  assert.deepEqual([method, pathname, body.timeZone, body.schedule], ["PATCH", "/api/jobs/one", "Pacific/Kiritimati", { kind: "once", at }]);
});

test("leaving a changed form asks; Escape and back take one step at a time", async () => {
  const { calls } = await mount();
  await click(button("Edit"));
  await pressEscape();
  assert.equal(screen.queryByRole("form"), null);
  assert.equal(calls.closed, 0);

  await click(button("Edit"));
  await type(screen.getByLabelText("Name"), "Changed");
  await pressEscape();
  await settle();
  const dialog = screen.getByRole("dialog", { name: "Leave without saving?" });
  await click(button("Keep editing", within(dialog)));
  assert.equal(screen.getByLabelText("Name").value, "Changed");
  await click(button("Cancel"));
  await click(button("Discard changes", within(screen.getByRole("dialog", { name: "Leave without saving?" }))));
  assert.equal(screen.queryByRole("form"), null);

  await pressEscape();
  assert.equal(calls.closed, 1);
});

test("on a narrow screen a row opens its own view and back returns to the list", async () => {
  mainWidth = 390;
  const { view, calls, controller } = await mount();
  assert.equal(details(view), null);
  await click(row(view, "later"));
  assert.deepEqual(rowNames(view), []);
  assert.match(details(view).textContent, /prompt of later/);
  await act(async () => { assert.equal(controller.current.back(), true); });
  assert.equal(rowNames(view).length, 4);
  await act(async () => { assert.equal(controller.current.back(), false); });
  assert.equal(calls.closed, 0);
});

test("a wake-up can be sent at once, and cancelling it takes two taps", async () => {
  const { view } = await mount();
  await click(row(view, "Deploy watch"));
  assert.match(details(view).textContent, /Check the deploy/);
  await click(button("Wake now"));
  assert.deepEqual(sent.at(-1), { method: "POST", pathname: "/api/sessions/s9/wakeups", body: { id: "w1", action: "now" } });
  const before = sent.length;
  await click(button("Cancel"));
  assert.equal(sent.length, before);
  await click(button("Tap again to cancel"));
  assert.deepEqual(sent.at(-1).body, { id: "w1", action: "cancel" });
});

test("a running frame naming one of its sessions reads the jobs again", async () => {
  const { view } = await mount();
  data.overview.jobs[2].activeRun = run("b2", { state: "running", waiting: true, endedAt: null });
  await act(async () => { for (const push of streams) push({ type: "running", runningSessionIds: ["session-b1"] }); });
  await settle(700);
  assert.match(row(view, "brief").textContent, /Waiting for your answer/);
});

test("a failed reload keeps what is shown and offers to try again", async () => {
  const { view } = await mount();
  failList = true;
  await click(button("Run now"));
  assert.equal(rowNames(view).length, 4);
  assert.ok(screen.getByText("Could not load your scheduled jobs."));
  failList = false;
  await click(button("Retry"));
  assert.equal(screen.queryByText("Could not load your scheduled jobs."), null);
});

test("locking empties the page and reads it again, without an open form", async () => {
  const { view } = await mount();
  await click(button("Edit"));
  data.overview.jobs = [];
  data.overview.wakeups = [];
  await act(async () => { applyLockFrame({ locked: true, configured: true, ids: [] }); });
  await waitFor(() => assert.ok(screen.getByText(/Nothing runs on its own yet/)));
  assert.equal(screen.queryByRole("form"), null);
  assert.deepEqual(rowNames(view), []);
});

test("an empty page offers examples that fill the form", async () => {
  data.overview.jobs = [];
  data.overview.wakeups = [];
  await mount();
  await click(button(/Weekly review/));
  assert.equal(screen.getByLabelText("Name").value, "Weekly review");
  assert.equal(screen.getByRole("radio", { name: "Chosen days" }).checked, true);
  assert.equal(screen.getByRole("button", { name: "Sunday" }).getAttribute("aria-pressed"), "true");
});
