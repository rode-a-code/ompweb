import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, before } from "node:test";
import React from "react";
const { act, cleanup, render, screen, waitFor, within } = await import("@testing-library/react/pure.js");

// A lock takes protected rows off the screen without forgetting anything about them: the unread check and a run that
// ended while locked are there again after the unlock.

const { SessionSidebar } = await import("./SessionSidebar.tsx");
const { lockRequest, resetLockStoreForTests } = await import("../lib/lock-store.ts");

const UNREAD_KEY = "omp-web:unread-session-ids";
const CHECK = "Finished — not opened yet";
const PROJECT = "/work/alpha";

function session(id, firstMessage, minutesAgo) {
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return { path: `${PROJECT}/${id}.jsonl`, id, cwd: PROJECT, projectRoot: PROJECT, created: at, modified: at, messageCount: 2, firstMessage };
}
const SESSIONS = [
  session("s-unread", "Secret unread task", 1),
  session("s-running", "Secret running task", 2),
  session("s-open", "Open task", 3),
];
const PROTECTED = ["s-unread", "s-running"];

/** Whether the fake server holds this browser locked. */
let locked = false;
/** While set, a lock does not reach the server; reads still do. */
let lockFails = false;
/** Every list read, by path. */
let reads = [];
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
function deliver(frame) {
  const id = [...eventStreams].findLast(([, channel]) => channel.kind === "running")?.[0];
  assert.ok(id, "the sidebar must hold a running channel");
  act(() => { eventWorker.onmessage({ data: { id, type: "message", data: JSON.stringify(frame) } }); });
}
const deliverRunning = (runningSessionIds) => deliver({ type: "running", runningSessionIds, exitedSessions: [] });

const inflight = new Set();
before(() => {
  globalThis.Worker = function Worker() { return eventWorker; };
  window.HTMLElement.prototype.scrollIntoView = () => {};
  globalThis.fetch = (url, init) => {
    const path = String(url).split("?")[0];
    if (path === "/api/sessions" || path === "/api/projects") reads.push(path);
    // A read loop would starve the timers: a server that stops answering lets the assertion report it.
    if (reads.length > 20) return new Promise(() => {});
    if (path === "/api/lock" && init?.method === "POST") {
      if (lockFails) return Promise.reject(new Error("offline"));
      locked = false;
    }
    const body = path === "/api/lock" ? lockStatus()
      : path === "/api/sessions" ? { sessions: locked ? SESSIONS.filter((s) => !PROTECTED.includes(s.id)) : SESSIONS, runningSessionIds: [], lock: lockStatus() }
        : path === "/api/projects" ? { projects: [{ path: PROJECT }], lock: lockStatus() }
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
  lockFails = false;
  reads = [];
});

const row = (title) => screen.getByText(title).closest(".session-item-row");
const mount = () => render(React.createElement(SessionSidebar, {
  selectedSessionId: "s-open",
  onSelectSession: () => {},
  addProjectOpen: false,
  setAddProjectOpen: () => {},
  onOpenArchive: () => {},
  skipInitialProjectSelection: true,
}));

test("a lock that has not reached the server does not make the lists be read over and over", async () => {
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify([PROJECT]));
  mount();
  await screen.findByText("Secret unread task");
  await drain();
  reads = [];
  lockFails = true;

  await act(async () => { screen.getByRole("button", { name: "Lock" }).click(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });

  assert.equal(screen.queryByText("Secret unread task"), null, "the page is locked at once");
  assert.ok(reads.length <= 2, `one read of each list, not ${reads.length}`);
});

test("unread and running marks of protected sessions come back after a lock", async () => {
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify([PROJECT]));
  localStorage.setItem(UNREAD_KEY, JSON.stringify(["s-unread"]));
  mount();
  await screen.findByText("Open task");
  await drain();
  deliverRunning(["s-running"]);

  locked = true;
  deliver({ type: "lock", ...lockStatus() });
  deliverRunning([]);
  await drain();
  assert.equal(screen.queryByText("Secret unread task"), null);
  assert.equal(screen.queryByText("Secret running task"), null);
  assert.ok(screen.getByText("Open task"));

  await act(async () => { await lockRequest({ op: "unlock", pin: "0000" }); });
  await screen.findByText("Secret running task");
  await waitFor(() => assert.ok(within(row("Secret running task")).getByLabelText(CHECK), "the run ended while locked"));
  assert.ok(within(row("Secret unread task")).getByLabelText(CHECK));
  assert.deepEqual(new Set(JSON.parse(localStorage.getItem(UNREAD_KEY))), new Set(PROTECTED));
});
