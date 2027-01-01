import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, before } from "node:test";
import React from "react";
const { act, cleanup, render, screen, waitFor, within } = await import("@testing-library/react/pure.js");

// The sidebar's Host resources section shows the sessions running right now from the sidebar's own live running set,
// never from the section's 10 s poll: as a count in its header, collapsed or expanded, and as the first group of its
// list, once each.

const { SessionSidebar } = await import("./SessionSidebar.tsx");
const { resetLockStoreForTests } = await import("../lib/lock-store.ts");

const PROJECT = "/work/alpha";
const OTHER = "/work/beta";

function session(id, firstMessage, cwd = PROJECT) {
  return { path: `${cwd}/${id}.jsonl`, id, cwd, projectRoot: cwd, created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z", messageCount: 2, firstMessage };
}
const SESSIONS = [
  session("s-a", "Alpha task"),
  session("s-b", "Beta task", OTHER),
  session("s-idle", "Idle task"),
  session("s-secret", "Secret task"),
];
const PROTECTED = ["s-secret"];
const HOSTS = [
  { id: "local", label: "", status: "online" },
  { id: "box", label: "Study PC", status: "online" },
];
const MiB = 1024 * 1024;
const loaded = (ch, sessionId, cwd, state, memoryBytes) => ({ ch, sessionId, cwd, state, watched: true, unloadAt: null, unloadReason: null, adopted: false, canUnload: state === "idle", memoryBytes, childProcesses: 0 });
/** What the daemon answers about this machine's omp children. */
const LOADED = [
  loaded("1", "s-a", PROJECT, "busy", 512 * MiB),
  loaded("2", "s-b", OTHER, "busy", 256 * MiB),
  loaded("3", "s-idle", PROJECT, "idle", 8 * MiB),
];
const resources = () => ({ hosts: HOSTS.map((host) => ({ ...host, resources: null, ageMs: null })) });
const loadedAnswer = () => ({ hosts: [{ id: "local", label: "", status: "online", problem: null, loaded: { sessions: LOADED, daemonMemoryBytes: null, otherOmp: null, sharedTools: null } }], serverMemoryBytes: null });

/** Whether the fake server holds this browser locked. */
let locked = false;
const lockStatus = () => ({
  configured: true, unlocked: !locked, autoLockMinutes: null, remainingMs: null,
  ids: PROTECTED, sessions: locked ? [] : PROTECTED, workspaces: [], working: 0, waiting: 0,
});

const eventStreams = new Map();
const eventWorker = {
  onmessage: null,
  onerror: null,
  postMessage(message) {
    if (message.op === "open") eventStreams.set(message.id, message.channel);
    else if (message.op === "close") eventStreams.delete(message.id);
  },
};
/** A frame on the running channel, then the sidebar's own reads it may cause, settled. */
async function deliver(frame) {
  const id = [...eventStreams].findLast(([, channel]) => channel.kind === "running")?.[0];
  assert.ok(id, "the sidebar must hold a running channel");
  await act(async () => { eventWorker.onmessage({ data: { id, type: "message", data: JSON.stringify(frame) } }); });
  await drain();
}
/** A running frame: `runs` are `{ id, cwd, hostId?, awaitingInput? }` as the server sends them. */
const deliverRunning = (...runs) => deliver({ type: "running", runningSessionIds: runs.map((run) => run.id), runningSessions: runs, exitedSessions: [] });

/** Every request's path, in order. */
let reads = [];
const inflight = new Set();
before(() => {
  globalThis.Worker = function Worker() { return eventWorker; };
  window.HTMLElement.prototype.scrollIntoView = () => {};
  globalThis.fetch = (url) => {
    const path = String(url).split("?")[0];
    reads.push(path);
    // A read loop would starve the timers: a server that stops answering lets the assertion report it.
    if (reads.length > 60) return new Promise(() => {});
    const body = path === "/api/lock" ? lockStatus()
      : path === "/api/sessions" ? { sessions: locked ? SESSIONS.filter((s) => !PROTECTED.includes(s.id)) : SESSIONS, runningSessionIds: [], lock: lockStatus() }
        : path === "/api/projects" ? { projects: [{ path: PROJECT }, { path: OTHER }], lock: lockStatus() }
          : path === "/api/hosts" ? { hosts: HOSTS, pools: [] }
            : path === "/api/hosts/resources" ? resources()
              : path === "/api/hosts/sessions" ? loadedAnswer()
                : {};
    const response = Promise.resolve(Response.json(body));
    inflight.add(response);
    void response.then(() => setTimeout(() => inflight.delete(response), 0));
    return response;
  };
});
const drain = () => act(async () => {
  do await new Promise((resolve) => setTimeout(resolve, 5));
  while (inflight.size > 0);
});
afterEach(async () => {
  await drain();
  cleanup();
  resetLockStoreForTests();
  localStorage.clear();
  locked = false;
  reads = [];
});

const opened = [];
const mount = async () => {
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify([PROJECT, OTHER]));
  render(React.createElement(SessionSidebar, {
    selectedSessionId: "s-idle",
    onSelectSession: (s) => opened.push(s),
    addProjectOpen: false,
    setAddProjectOpen: () => {},
    onOpenArchive: () => {},
    skipInitialProjectSelection: true,
  }));
  await screen.findByText("Idle task");
  await drain();
};
/** The section's collapse button; its text ends with the notes at its right end. */
const header = () => screen.getByRole("button", { name: /^Host Resources/ });
/** The count in the header ("2" for "2 running"), null when nothing runs. */
const count = () => header().textContent.match(/(\d+) running/)?.[1] ?? null;
const expand = async () => {
  await act(async () => { header().click(); });
  await waitFor(() => assert.equal(header().getAttribute("aria-expanded"), "true"));
};
const group = () => screen.getByRole("list", { name: "Running" });
/** The titles of the group's rows, in order (each row's first line, which also titles it). */
const groupTitles = () => within(group()).getAllByRole("button").map((button) => button.querySelector("[title]").getAttribute("title"));
const groupButtons = () => within(group()).getAllByRole("button");
/** The row of a session that does not wait: its button is "Open <title>". */
const row = (title) => screen.getByRole("button", { name: `Open ${title}` });

test("the header counts the sessions running, collapsed and expanded, and nothing at zero", async () => {
  await mount();
  assert.equal(count(), null);
  assert.doesNotMatch(header().textContent, /running/);

  await deliverRunning({ id: "s-a", cwd: PROJECT }, { id: "s-b", cwd: OTHER });
  assert.equal(count(), "2");
  assert.equal(header().querySelector("[data-waiting]"), null, "nothing waits: the count carries no mark");
  assert.equal(header().textContent, "Host Resources2 running", "the count is part of the button's name");
  assert.equal(screen.queryByRole("list", { name: "Running" }), null, "collapsed, the list is not drawn");

  await expand();
  assert.equal(count(), "2");
  assert.deepEqual(groupTitles(), ["Alpha task", "Beta task"], "in the order of the session list");

  await act(async () => { header().click(); });
  assert.equal(header().getAttribute("aria-expanded"), "false");
  assert.equal(count(), "2", "collapsed again, the count stays");

  await deliverRunning();
  assert.equal(count(), null);
  assert.doesNotMatch(header().textContent, /running/);
});

test("a session waiting for an answer comes first, says so and marks the count", async () => {
  await mount();
  await deliverRunning({ id: "s-a", cwd: PROJECT }, { id: "s-b", cwd: OTHER, awaitingInput: true });
  assert.equal(count(), "2");
  assert.equal(header().querySelector("[data-waiting]")?.getAttribute("data-waiting"), "true");

  await expand();
  assert.deepEqual(groupTitles(), ["Beta task", "Alpha task"], "the waiting one first, the rest in list order");
  const [first, second] = groupButtons();
  assert.equal(first.getAttribute("aria-label"), "Open Beta task, Waiting for your input", "its name says it waits too");
  assert.equal(second.getAttribute("aria-label"), "Open Alpha task");
  assert.ok(within(first).getByText("Waiting for your input"));
  assert.equal(within(second).queryByText("Waiting for your input"), null);
  // The loaded answer may or may not have arrived by now; when it has, the memory stands between.
  assert.match(first.textContent, /^Beta taskbeta( · \d+ MiB)? · Waiting for your input$/, "the second line names the workspace folder, then says it waits");
  assert.doesNotMatch(first.textContent, /Study PC|This machine/, "no host name on this machine");
  assert.match(second.textContent, /^Alpha taskalpha( · \d+ MiB)?$/, "the one that does not wait says nothing about waiting");

  await deliverRunning({ id: "s-a", cwd: PROJECT });
  assert.equal(count(), "1");
  assert.equal(header().querySelector("[data-waiting]"), null, "the one that waits left: no mark on a count without it");
  assert.deepEqual(groupTitles(), ["Alpha task"]);
});

test("a click opens the session; a run the list lacks yet is named after its workspace and host", async () => {
  await mount();
  await deliverRunning(
    { id: "s-a", cwd: PROJECT },
    { id: "s-new", cwd: "/work/gamma" },
    { id: "s-remote", cwd: "/srv/web", hostId: "box" },
  );
  assert.equal(count(), "3");
  await expand();
  const titles = (list) => within(list).getAllByRole("button").map((button) => button.querySelector("[title]").getAttribute("title"));
  assert.deepEqual(screen.getAllByRole("list", { name: "Running" }).map(titles), [["Alpha task", "gamma"], ["web"]],
    "each under its own host, the listed one before the placeholder");

  await act(async () => { row("Alpha task").click(); });
  assert.equal(opened.at(-1)?.id, "s-a");
  await act(async () => { row("gamma").click(); });
  assert.equal(opened.at(-1)?.id, "s-new");
  assert.equal(opened.at(-1)?.cwd, "/work/gamma", "the click opens the session as its placeholder row would");
  await act(async () => { row("web").click(); });
  assert.equal(opened.at(-1)?.id, "s-remote");
  assert.equal(opened.at(-1)?.hostId, "box");
  assert.match(row("web").textContent, /Study PC/, "the host is named when it is not this machine");
  assert.doesNotMatch(row("gamma").textContent, /local|Study PC/);
});

test("a session of the Running group stands there only, with the memory the loaded answer knows", async () => {
  await mount();
  await deliverRunning({ id: "s-a", cwd: PROJECT }, { id: "s-b", cwd: OTHER });
  await expand();
  await waitFor(() => assert.ok(screen.getByRole("list", { name: "Loaded sessions" })), "the loaded answer arrived");

  const listed = within(screen.getByRole("list", { name: "Loaded sessions" })).getAllByRole("button", { name: /^Open / }).map((button) => button.getAttribute("aria-label"));
  assert.deepEqual(listed, ["Open Idle task"], "the host's list leaves out what the Running group shows");
  assert.equal(screen.getAllByRole("button", { name: "Open Alpha task" }).length, 1);
  assert.equal(screen.getAllByRole("button", { name: "Open Beta task" }).length, 1);
  assert.match(row("Alpha task").textContent, /^Alpha taskalpha · 512 MiB$/, "the second line: workspace folder, then the memory the loaded answer knows");
  const order = [screen.getByRole("button", { name: "Resources of This machine" }), screen.getAllByText(/^omp memory/)[0], group(), screen.getByRole("list", { name: "Loaded sessions" })];
  order.reduce((above, below) => {
    assert.ok(above.compareDocumentPosition(below) & Node.DOCUMENT_POSITION_FOLLOWING, "machine, its memory, what runs, the rest");
    return below;
  });

  // The daemon's answer lags behind the live set: every child it lists now runs.
  await deliverRunning({ id: "s-a", cwd: PROJECT }, { id: "s-b", cwd: OTHER }, { id: "s-idle", cwd: PROJECT });
  assert.equal(count(), "3");
  assert.equal(screen.queryByRole("list", { name: "Loaded sessions" }), null);
  assert.equal(screen.queryByText("No loaded sessions"), null, "they are not missing, they run");
});

test("running frames do not make the section ask again", async () => {
  await mount();
  await expand();
  await waitFor(() => assert.ok(screen.getByRole("list", { name: "Loaded sessions" })));
  const asked = (path) => reads.filter((read) => read === path).length;
  const resourcesBefore = asked("/api/hosts/resources");
  const sessionsBefore = asked("/api/hosts/sessions");
  assert.ok(resourcesBefore >= 1 && sessionsBefore >= 1, "each poll asked at least once");

  await deliverRunning({ id: "s-a", cwd: PROJECT });
  await deliverRunning({ id: "s-a", cwd: PROJECT }, { id: "s-b", cwd: OTHER });
  await deliverRunning({ id: "s-b", cwd: OTHER, awaitingInput: true });
  await deliverRunning();
  await drain();

  assert.equal(asked("/api/hosts/resources"), resourcesBefore, "a frame restarts no poll");
  assert.equal(asked("/api/hosts/sessions"), sessionsBefore);
});

test("a locked session is neither counted nor listed", async () => {
  await mount();
  await deliverRunning({ id: "s-a", cwd: PROJECT }, { id: "s-secret", cwd: PROJECT });
  await expand();
  assert.equal(count(), "2");
  assert.deepEqual(groupTitles(), ["Alpha task", "Secret task"]);

  locked = true;
  await deliver({ type: "lock", ...lockStatus() });
  // The frame that raced the lock still names it; the set on screen must not.
  await deliverRunning({ id: "s-a", cwd: PROJECT }, { id: "s-secret", cwd: PROJECT });
  await drain();
  await waitFor(() => assert.equal(header().getAttribute("aria-expanded"), "true"), "the section came back expanded");
  assert.equal(count(), "1");
  assert.deepEqual(groupTitles(), ["Alpha task"]);
  assert.equal(screen.queryByRole("button", { name: "Open Secret task" }), null);
});
