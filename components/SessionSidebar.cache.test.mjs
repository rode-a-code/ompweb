import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import React from "react";
import { fakeIndexedDB } from "../tests/fake-indexeddb.mjs";
const { act, cleanup, render, screen, waitFor } = await import("@testing-library/react/pure.js");

// The sidebar paints the session list this browser cached before the server
// answers, never takes running state or a validator from it, and lets the
// first live answer replace it wholesale.

const { SessionSidebar } = await import("./SessionSidebar.tsx");
const { SESSION_CACHE_ENABLED_KEY, getCachedList, getCachedProjects, putCachedList, putCachedProjects } = await import("../lib/session-cache.ts");
const { readSessionList, resetSessionListStoreForTests } = await import("../lib/session-list-store.ts");
const { applyLockFrame, resetLockStoreForTests } = await import("../lib/lock-store.ts");

const PROJECT = "/work/alpha";
function session(id, firstMessage, minutesAgo = 1) {
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return { path: `${PROJECT}/${id}.jsonl`, id, cwd: PROJECT, projectRoot: PROJECT, created: at, modified: at, messageCount: 2, firstMessage };
}
const CACHED = [session("c-keep", "Cached keep", 5), session("c-gone", "Cached gone", 6)];

/** The tab side of the shared event-stream worker, so a test can push `running` frames. */
const eventStreams = new Map();
const eventWorker = {
  onmessage: null,
  onerror: null,
  postMessage(message) {
    if (message.op === "open") eventStreams.set(message.id, message.channel);
    else if (message.op === "close") eventStreams.delete(message.id);
  },
};
function deliverRunning(runningSessionIds, runningSessions = []) {
  const id = [...eventStreams].findLast(([, channel]) => channel.kind === "running")?.[0];
  assert.ok(id, "the sidebar must hold a running channel");
  act(() => {
    eventWorker.onmessage({ data: { id, type: "message", data: JSON.stringify({ type: "running", runningSessionIds, runningSessions, exitedSessions: [] }) } });
  });
}

const originalFetch = globalThis.fetch;
let idb;
/** Every /api/sessions request's If-None-Match, in order. */
let listRequests;
/** Answers /api/sessions; a test replaces it to hold or fail the live load. */
let answerList;
/** Answers /api/projects. */
let answerProjects;

beforeEach(() => {
  idb = fakeIndexedDB();
  globalThis.indexedDB = idb;
  globalThis.Worker = function Worker() { return eventWorker; };
  window.HTMLElement.prototype.scrollIntoView = () => {};
  localStorage.clear();
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify([PROJECT]));
  resetSessionListStoreForTests();
  listRequests = [];
  answerList = () => Response.json({ sessions: CACHED });
  answerProjects = () => Response.json({ projects: [{ path: PROJECT }] });
  globalThis.fetch = (url, init = {}) => {
    const path = String(url).split("?")[0];
    if (path === "/api/sessions") {
      listRequests.push(init.headers?.["If-None-Match"] ?? null);
      return Promise.resolve(answerList(init));
    }
    if (path === "/api/projects") return Promise.resolve(answerProjects());
    return Promise.resolve(Response.json({}));
  };
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  globalThis.indexedDB = undefined;
  localStorage.clear();
  resetSessionListStoreForTests();
});

/** A live answer the test releases itself. */
function heldList() {
  const held = {};
  answerList = () => new Promise((resolve) => { held.release = (body, init) => resolve(Response.json(body, init)); });
  return held;
}

/** A workspace list the test releases itself. */
function heldProjects() {
  const held = {};
  answerProjects = () => new Promise((resolve) => { held.release = (projects) => resolve(Response.json({ projects })); });
  return held;
}

function props(extra = {}) {
  return { selectedSessionId: null, onSelectSession() {}, addProjectOpen: false, setAddProjectOpen() {}, onOpenArchive() {}, skipInitialProjectSelection: true, ...extra };
}

async function seedCache(sessions = CACHED, pinnedSessionIds = []) {
  await putCachedList({ sessions, pinnedSessionIds });
}

const settle = (ms = 30) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

test("cached rows paint before the live answer, which replaces them wholesale", async () => {
  await seedCache();
  const held = heldList();
  render(React.createElement(SessionSidebar, props()));
  await screen.findByText("Cached keep");
  assert.ok(screen.getByText("Cached gone"));
  assert.equal(readSessionList().source, "cache");
  assert.deepEqual(readSessionList().sessions.map((entry) => entry.id), ["c-keep", "c-gone"]);

  await act(async () => { held.release({ sessions: [session("c-keep", "Cached keep"), session("live-new", "Live new")] }); });
  await screen.findByText("Live new");
  await waitFor(() => assert.equal(screen.queryByText("Cached gone"), null));
  assert.equal(readSessionList().source, "live");
});

test("an empty live list still replaces the cached rows", async () => {
  await seedCache();
  const held = heldList();
  render(React.createElement(SessionSidebar, props()));
  await screen.findByText("Cached keep");
  await act(async () => { held.release({ sessions: [] }); });
  await waitFor(() => assert.equal(screen.queryByText("Cached keep"), null));
  assert.deepEqual(readSessionList().sessions, []);
});

test("cached pins paint in the pinned group until the live pins arrive", async () => {
  await seedCache(CACHED, ["c-gone"]);
  const held = heldList();
  render(React.createElement(SessionSidebar, props()));
  await waitFor(() => assert.ok(document.querySelector(".sidebar-pinned-sessions")?.textContent.includes("Cached gone")));
  await act(async () => { held.release({ sessions: CACHED, pinnedSessionIds: [] }); });
  await waitFor(() => assert.equal(document.querySelector(".sidebar-pinned-sessions"), null));
});

test("running state stays empty until the server answers and the cache never holds any", async () => {
  await seedCache();
  const held = heldList();
  render(React.createElement(SessionSidebar, props()));
  await screen.findByText("Cached keep");
  const cached = readSessionList();
  assert.deepEqual(cached.runningSessionIds, []);
  assert.deepEqual(cached.runningSessions, []);
  assert.equal(screen.queryAllByLabelText("Agent running").length, 0, "no cached row is running");

  await act(async () => { held.release({ sessions: CACHED, runningSessionIds: ["c-keep"], runningSessions: [{ id: "c-keep", cwd: PROJECT, awaitingInput: true }] }); });
  await waitFor(() => assert.deepEqual(readSessionList().runningSessionIds, ["c-keep"]));
  await waitFor(() => assert.equal(screen.queryAllByLabelText("Agent running").length, 1), { timeout: 3000 });
  assert.equal(readSessionList().runningSessions[0].awaitingInput, true);

  const stored = idb.entries.get("list");
  assert.deepEqual(Object.keys(stored).sort(), ["categories", "id", "pinnedSessionIds", "savedAt", "sessions"], "only rows, pins and categories are written");
});

test("the first request carries no validator even with a cached list, later ones carry the live one", async () => {
  await seedCache();
  answerList = () => Response.json({ sessions: CACHED }, { headers: { ETag: '"live-tag"' } });
  render(React.createElement(SessionSidebar, props()));
  await waitFor(() => assert.equal(readSessionList().source, "live"));
  assert.deepEqual(listRequests, [null]);
  answerList = (init) => init.headers?.["If-None-Match"] === '"live-tag"' ? new Response(null, { status: 304 }) : Response.json({ sessions: [] });
  await act(async () => { window.dispatchEvent(new window.Event("online")); });
  await waitFor(() => assert.equal(listRequests.length, 2));
  assert.equal(listRequests[1], '"live-tag"');
});

test("every live answer refreshes the cached list", async () => {
  await seedCache();
  answerList = () => Response.json({ sessions: [session("fresh", "Fresh row")], pinnedSessionIds: ["fresh"] });
  render(React.createElement(SessionSidebar, props()));
  await screen.findByText("Fresh row");
  await waitFor(async () => {
    const cached = await getCachedList();
    assert.deepEqual(cached?.sessions.map((entry) => entry.id), ["fresh"]);
    assert.deepEqual(cached?.pinnedSessionIds, ["fresh"]);
  });
});

test("a failed first load leaves the cached rows under the error banner", async () => {
  await seedCache();
  answerList = () => new Response("down", { status: 503 });
  render(React.createElement(SessionSidebar, props()));
  await screen.findByText(/Failed to load sessions/);
  assert.ok(screen.getByText("Cached keep"));
  assert.equal(readSessionList().source, "cache", "the shared list stays cached, never live");
});

test("running frames reach the shared list the tabs read", async () => {
  await seedCache();
  render(React.createElement(SessionSidebar, props()));
  await waitFor(() => assert.equal(readSessionList().source, "live"));
  deliverRunning(["c-keep"], [{ id: "c-keep", cwd: PROJECT, awaitingInput: true }]);
  await settle();
  assert.deepEqual(readSessionList().runningSessionIds, ["c-keep"]);
  assert.equal(readSessionList().runningSessions[0].awaitingInput, true);
  deliverRunning([]);
  await settle();
  assert.deepEqual(readSessionList().runningSessionIds, []);
});

test("a remounted sidebar does not turn the shared live list back into a cached one", async () => {
  await seedCache();
  const first = render(React.createElement(SessionSidebar, props()));
  await waitFor(() => assert.equal(readSessionList().source, "live"));
  first.unmount();
  const held = heldList();
  render(React.createElement(SessionSidebar, props()));
  await settle();
  assert.equal(readSessionList().source, "live");
  await act(async () => { held.release({ sessions: CACHED }); });
});

test("a ?session= link found in the cached rows restores before the live answer", async () => {
  await seedCache();
  heldList();
  const selected = [];
  render(React.createElement(SessionSidebar, props({ skipInitialProjectSelection: false, initialSessionId: "c-keep", onSelectSession: (target, restored) => selected.push([target.id, restored]) })));
  await waitFor(() => assert.deepEqual(selected, [["c-keep", true]]));
  assert.equal(listRequests.length, 1, "no extra list request was needed");
});

test("a ?session= link missing from the cached rows waits for the live list instead of retrying", async () => {
  await seedCache();
  const held = heldList();
  const selected = [];
  let done = 0;
  render(React.createElement(SessionSidebar, props({
    skipInitialProjectSelection: false,
    initialSessionId: "live-only",
    onSelectSession: (target, restored) => selected.push([target.id, restored]),
    onInitialRestoreDone: () => { done += 1; },
  })));
  await screen.findByText("Cached keep");
  // A retry would fire after INITIAL_RESTORE_RETRY_MS (1 s) and abort the live fetch.
  await settle(1300);
  assert.equal(listRequests.length, 1, "no retry while the first live answer is pending");
  assert.deepEqual(selected, []);
  assert.equal(done, 0);

  await act(async () => { held.release({ sessions: [...CACHED, session("live-only", "Only on the server")] }); });
  await waitFor(() => assert.deepEqual(selected, [["live-only", true]]));
  assert.equal(done, 0);
  assert.equal(listRequests.length, 1);
});

test("a failed live load ends the wait so the not-found path can run", async () => {
  await seedCache();
  answerList = () => new Response("down", { status: 503 });
  render(React.createElement(SessionSidebar, props({ skipInitialProjectSelection: false, initialSessionId: "missing" })));
  await screen.findByText(/Failed to load sessions/);
  // The wait is over: the restore retries the list instead of staying parked.
  await waitFor(() => assert.ok(listRequests.length >= 2), { timeout: 3000 });
});

test("a password_required 401 on the list clears the cache and shows no error", async () => {
  await seedCache();
  const signedOut = () => Response.json({ error: "Password required", code: "password_required" }, { status: 401 });
  answerList = signedOut;
  answerProjects = signedOut;
  render(React.createElement(SessionSidebar, props()));
  await waitFor(() => assert.equal(idb.entries.size, 0), { timeout: 3000 });
  assert.equal(screen.queryByText(/Failed to load sessions/), null);
  assert.equal(readSessionList().source === "live", false, "a signed-out answer is not a live list");
});

test("cached workspaces and their sessions paint before /api/projects answers, without pruning expansion state", async () => {
  await seedCache();
  await putCachedProjects([{ path: PROJECT }]);
  const storedExpansion = () => JSON.parse(localStorage.getItem("omp-web:expanded-projects"));
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify([PROJECT, "/work/added-elsewhere"]));
  const list = heldList();
  const projects = heldProjects();
  render(React.createElement(SessionSidebar, props()));
  await screen.findByText("Cached keep");
  await act(async () => { list.release({ sessions: CACHED }); });
  await settle();
  assert.ok(storedExpansion().includes("/work/added-elsewhere"), "cached workspaces prune nothing");

  await act(async () => { projects.release([{ path: PROJECT }, { path: "/work/live-only" }]); });
  await waitFor(() => assert.ok(!storedExpansion().includes("/work/added-elsewhere")));
  await waitFor(async () => assert.deepEqual(await getCachedProjects(), [{ path: PROJECT }, { path: "/work/live-only" }]));
});

test("a workspace auto-selected from the cache is picked again from the live list", async () => {
  await seedCache();
  await putCachedProjects([{ path: "/work/old" }]);
  const projects = heldProjects();
  const cwds = [];
  render(React.createElement(SessionSidebar, props({ skipInitialProjectSelection: false, onCwdChange: (cwd) => cwds.push(cwd) })));
  await waitFor(() => assert.deepEqual(cwds, ["/work/old"]));
  await waitFor(() => assert.equal(readSessionList().source, "live"));
  await act(async () => { projects.release([{ path: PROJECT }]); });
  await waitFor(() => assert.deepEqual(cwds, ["/work/old", PROJECT]));
});

test("another 401 is an ordinary load failure and keeps the cache", async () => {
  await seedCache();
  answerList = () => Response.json({ error: "nope" }, { status: 401 });
  render(React.createElement(SessionSidebar, props()));
  await screen.findByText(/Failed to load sessions/);
  assert.ok(idb.entries.has("list"));
});

test("with the cache turned off the sidebar behaves as it did: skeleton, then live rows only", async () => {
  await seedCache();
  localStorage.setItem(SESSION_CACHE_ENABLED_KEY, "false");
  const held = heldList();
  render(React.createElement(SessionSidebar, props()));
  await settle();
  assert.ok(document.querySelector('[role="status"][aria-label="Loading sessions…"], [role="status"] .skeleton'), "the skeleton shows while the live list is pending");
  assert.equal(screen.queryByText("Cached keep"), null);
  assert.equal(readSessionList().source, "none");
  await act(async () => { held.release({ sessions: [session("live", "Live row")] }); });
  await screen.findByText("Live row");
  assert.deepEqual(listRequests, [null]);
});

test("with nothing cached the requests are the same as before the cache existed", async () => {
  answerList = () => Response.json({ sessions: [session("live", "Live row")] }, { headers: { ETag: '"t"' } });
  render(React.createElement(SessionSidebar, props()));
  await screen.findByText("Live row");
  assert.deepEqual(listRequests, [null]);
  assert.equal(readSessionList().source, "live");
});

// ---------------------------------------------------------------------------
// The stored answer and its validator: the first request after a start asks whether that text is still the list.
// ---------------------------------------------------------------------------
const storedAnswer = (sessions, fields = {}) => ({ body: JSON.stringify({ sessions, ...fields }), etag: '"kept"' });
async function seedAnswer(sessions = CACHED, fields) {
  await putCachedList({ sessions, pinnedSessionIds: [], answer: storedAnswer(sessions, fields) });
}
const notModified = (init) => init.headers?.["If-None-Match"] === '"kept"' ? new Response(null, { status: 304 }) : Response.json({ sessions: [session("fresh", "Fresh row")] });

test("a 304 to the stored validator makes the stored answer the live list", async () => {
  await seedAnswer(CACHED, { runningSessionIds: ["c-keep"], runningSessions: [{ id: "c-keep", cwd: PROJECT }] });
  answerList = notModified;
  render(React.createElement(SessionSidebar, props()));
  await waitFor(() => assert.equal(readSessionList().source, "live"));
  assert.equal(listRequests[0], '"kept"', "the stored validator goes with the first request");
  assert.ok(screen.getByText("Cached keep"));
  assert.deepEqual(readSessionList().runningSessionIds, ["c-keep"], "a confirmed answer brings its running state");

  // A run that appears reloads the list once; let that settle before asking again.
  await settle();
  const before = listRequests.length;
  await act(async () => { window.dispatchEvent(new window.Event("online")); });
  await waitFor(() => assert.equal(listRequests.length, before + 1));
  assert.equal(listRequests.at(-1), '"kept"', "the accepted validator is the sidebar's own from then on");
});

test("a changed list replaces the stored answer and its validator", async () => {
  await seedAnswer();
  answerList = () => Response.json({ sessions: [session("fresh", "Fresh row")] }, { headers: { ETag: '"new"' } });
  render(React.createElement(SessionSidebar, props()));
  await screen.findByText("Fresh row");
  await waitFor(() => assert.equal(idb.entries.get("list").etag, '"new"'));
  assert.deepEqual(JSON.parse(idb.entries.get("list").body).sessions.map((entry) => entry.id), ["fresh"]);
  assert.deepEqual(listRequests, ['"kept"']);
});

test("a first request that another one replaces leaves the stored validator usable", async () => {
  await seedAnswer();
  answerList = () => new Promise(() => {});
  const view = render(React.createElement(SessionSidebar, props()));
  await waitFor(() => assert.equal(listRequests.length, 1));
  answerList = notModified;
  view.rerender(React.createElement(SessionSidebar, props({ refreshKey: 1 })));
  await waitFor(() => assert.equal(readSessionList().source, "live"));
  assert.deepEqual(listRequests, ['"kept"', '"kept"']);
  assert.ok(screen.getByText("Cached keep"));
});

test("a lock before the first answer makes the stored validator unusable", async (t) => {
  t.after(() => resetLockStoreForTests());
  await seedAnswer();
  answerList = () => new Promise(() => {});
  render(React.createElement(SessionSidebar, props()));
  await waitFor(() => assert.equal(listRequests.length, 1));
  answerList = notModified;
  await act(async () => { applyLockFrame({ configured: true, unlocked: false, autoLockMinutes: null, remainingMs: null, ids: [], sessions: [], workspaces: [], working: 0, waiting: 0 }); });
  await screen.findByText("Fresh row");
  assert.deepEqual(listRequests, ['"kept"', null]);
});

test("cached rows that are read after the live answer never replace it", async () => {
  await seedCache();
  idb.hold = true; // the read of the cached list waits behind the store
  answerList = () => Response.json({ sessions: [session("live-new", "Live new")] });
  render(React.createElement(SessionSidebar, props()));
  await screen.findByText("Live new");
  idb.hold = false;
  await act(async () => { idb.release(); await new Promise((resolve) => setTimeout(resolve, 40)); });
  assert.equal(screen.queryByText("Cached keep"), null, "the late read is dropped");
  assert.ok(screen.getByText("Live new"));
  assert.equal(readSessionList().source, "live");
  assert.deepEqual(readSessionList().sessions.map((entry) => entry.id), ["live-new"]);
});

test("a restore target that neither the cached rows nor the server's list has reports a live miss", async () => {
  await seedCache();
  const outcomes = [];
  render(React.createElement(SessionSidebar, props({
    skipInitialProjectSelection: false,
    initialSessionId: "nowhere",
    onInitialRestoreDone: (outcome) => outcomes.push(outcome),
  })));
  await waitFor(() => assert.deepEqual(outcomes, [{ live: true }]), { timeout: 15000 });
});

test("a restore target missing while the server cannot be reached is never reported as gone", async () => {
  await seedCache();
  answerList = () => new Response("down", { status: 503 });
  const outcomes = [];
  render(React.createElement(SessionSidebar, props({
    skipInitialProjectSelection: false,
    initialSessionId: "nowhere",
    onInitialRestoreDone: (outcome) => outcomes.push(outcome),
  })));
  await screen.findByText(/Failed to load sessions/);
  await settle(2500);
  assert.deepEqual(outcomes.filter((outcome) => outcome.live), [], "cached rows and a failed list prove nothing about the session");
});
