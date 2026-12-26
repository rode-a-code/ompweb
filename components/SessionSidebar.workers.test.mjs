import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, before } from "node:test";
import React from "react";
const { act, cleanup, fireEvent, render, screen, waitFor, within } = await import("@testing-library/react/pure.js");
const { default: userEvent } = await import("@testing-library/user-event");

// Worker sessions (an orchestrator's) leave the list for one Workers row, on
// the session list's own first messages and the server's marks.

const { SessionSidebar } = await import("./SessionSidebar.tsx");
const { ToastProvider } = await import("./ui/toast.tsx");

const PROJECT = "/work/proj";
const OPEN_KEY = "omp-web:workers-open";
const ORDER = 'Read tmp/orca/review-c.md (path from D:/repo) and do what it says, start to finish. Another agent, "Main", reads your report file when you are done.';
const ORCA_DISPATCH = "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nYour coordinator's terminal handle is: term_370d671b-cd14-4cc9-a01f-6a85b265bc09\nYour task ID is: task_e173f9cc5fcd";

function session(id, name, firstMessage, minutesAgo) {
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return { path: `${PROJECT}/${id}.jsonl`, id, cwd: PROJECT, projectRoot: PROJECT, name, created: at, modified: at, messageCount: 2, firstMessage };
}
// Newest first: the Sessions view lists them by last run.
const SESSIONS = [
  session("kept", "Kept listed", ORDER, 1),          // an order the user marked "not a worker"
  session("chat", "Chat about Orca", "I use orca daily", 2),
  session("w3", "Marked worker", "a plain first message", 3), // a chat the user marked as a worker
  session("w2", "Worker two", ORCA_DISPATCH, 4),
  session("w1", "Worker one", ORDER, 5),
  session("pw", "Pinned worker", ORDER, 6),
  { ...session("unused", undefined, "(no messages)", 90), messageCount: 0 },
];
const LISTED = ["Kept listed", "Chat about Orca"];

/** What /api/sessions serves; a test sets the marks before mounting. */
let workerSessionIds;
let notWorkerSessionIds;
let pinnedSessionIds;
/** Answers a PATCH (its body and path); a test sets it. */
let answerPatch;
const writes = [];

/** The tab side of the shared event-stream worker (lib/event-stream.ts), so a
 *  test can push `running` frames on the channel the sidebar opened. */
const eventStreams = new Map();
const eventWorker = {
  onmessage: null,
  onerror: null,
  postMessage(message) {
    if (message.op === "open") eventStreams.set(message.id, message.channel);
    else if (message.op === "close") eventStreams.delete(message.id);
  },
};
function deliverRunning(runningSessions) {
  const id = [...eventStreams].findLast(([, channel]) => channel.kind === "running")?.[0];
  assert.ok(id, "the sidebar must hold a running channel");
  act(() => {
    eventWorker.onmessage({ data: { id, type: "message", data: JSON.stringify({ type: "running", runningSessionIds: runningSessions.map((entry) => entry.id ?? entry), runningSessions, exitedSessions: [] }) } });
  });
}

/** Responses still being consumed; drained before each test ends so no state
 *  update lands after the DOM globals are torn down. */
const inflight = new Set();
function settle(response) {
  const promise = Promise.resolve(response).then((settled) => (settled instanceof Response ? settled : Response.json(settled.body, { status: settled.status ?? 200 })));
  inflight.add(promise);
  void promise.then(() => setTimeout(() => inflight.delete(promise), 0));
  return promise;
}
before(() => {
  globalThis.Worker = function Worker() { return eventWorker; };
  window.HTMLElement.prototype.scrollIntoView = () => {};
  globalThis.fetch = (url, init = {}) => {
    const path = String(url).split("?")[0];
    if (path === "/api/sessions") {
      return settle(Response.json({ sessions: SESSIONS, runningSessionIds: [], runningSessions: [], pinnedSessionIds, workerSessionIds, notWorkerSessionIds }));
    }
    if (path === "/api/projects") return settle(Response.json({ projects: [{ path: PROJECT }] }));
    if (init.method === "PATCH") {
      const body = JSON.parse(init.body);
      writes.push(body);
      return settle(answerPatch(body, path));
    }
    return settle(Response.json({}));
  };
});
afterEach(async () => {
  await act(async () => {
    while (inflight.size > 0) await new Promise((resolve) => setTimeout(resolve, 5));
  });
  cleanup();
  localStorage.clear();
  writes.length = 0;
});

const noop = () => {};
function sidebar(props = {}) {
  return React.createElement(ToastProvider, null, React.createElement(SessionSidebar, {
    selectedSessionId: null,
    onSelectSession: noop,
    addProjectOpen: false,
    setAddProjectOpen: noop,
    onOpenArchive: noop,
    skipInitialProjectSelection: true,
    usageVisible: false,
    ...props,
  }));
}
function mount(props = {}) {
  return render(sidebar(props));
}
/** The Sessions view, once its list arrived. */
async function showSessionsView(ui = mount()) {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Sessions" })); });
  await waitFor(() => assert.ok(recentTitles().length > 0));
  return ui;
}
/** Each row's title: the first span of its button (the Sessions view adds the workspace's name after it). */
const rowTitles = (root) => [...root.querySelectorAll(".session-item-button")].map((row) => row.querySelector("span").textContent);
const workersRow = () => document.querySelector(".sidebar-workers");
const workersHeader = () => within(workersRow()).getByRole("button", { name: /Workers/ });
const workersCount = () => /\(\d+\)/.exec(workersRow().textContent)?.[0] ?? null;
const workersMark = () => workersRow().querySelector(".sidebar-project-activity");
const recentTitles = () => rowTitles(document.querySelector(".sidebar-recent-sessions"));
const follows = (first, second) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

/** A session row's menu item by its label (the shortcut key follows it in a `<kbd>`). */
async function clickMenuItem(title, label) {
  const row = await waitFor(() => {
    const found = [...document.querySelectorAll(".session-item-row")].find((element) => element.textContent.includes(title));
    assert.ok(found, `${title} is listed`);
    return found;
  });
  const user = userEvent.setup();
  await user.click(within(row).getByRole("button", { name: "Project actions" }));
  await user.click(await screen.findByRole("menuitem", { name: new RegExp(`^${label}W?$`) }));
}

test("worker sessions leave the Sessions view for one collapsed Workers row after Pinned, remembered once opened", async () => {
  workerSessionIds = ["w3"]; notWorkerSessionIds = ["kept"]; pinnedSessionIds = ["pw"];
  answerPatch = () => ({ status: 200, body: { ok: true } });
  const { unmount } = await showSessionsView();

  // Detected from the first message (the order, Orca's own prompt) and the one marked by hand: three.
  assert.equal(workersCount(), "(3)", "pinned and not-a-worker sessions are not counted");
  assert.equal(workersHeader().getAttribute("aria-expanded"), "false", "collapsed by default");
  assert.deepEqual(rowTitles(workersRow()), [], "closed, it lists none");
  assert.deepEqual(recentTitles(), LISTED, "the list keeps the override and the chat");
  const pinned = document.querySelector(".sidebar-pinned-sessions");
  assert.ok(rowTitles(pinned).some((text) => text.startsWith("Pinned worker")), "a pinned worker stays in Pinned");
  assert.ok(follows(pinned, workersRow()) && follows(workersRow(), document.querySelector(".sidebar-recent-sessions")), "the row sits after Pinned, before the list");
  assert.equal(workersMark(), null, "nothing running, finished or exited: no mark");
  assert.equal(localStorage.getItem(OPEN_KEY), null);

  const user = userEvent.setup();
  await user.click(workersHeader());
  assert.equal(workersHeader().getAttribute("aria-expanded"), "true");
  assert.deepEqual(rowTitles(workersRow()), ["Marked worker", "Worker two", "Worker one"], "last run first");
  assert.equal(localStorage.getItem(OPEN_KEY), "1", "remembered in this browser");

  unmount();
  await showSessionsView();
  assert.equal(workersHeader().getAttribute("aria-expanded"), "true", "still open after a remount");
  await userEvent.setup().click(workersHeader());
  assert.equal(workersHeader().getAttribute("aria-expanded"), "false");
  assert.equal(localStorage.getItem(OPEN_KEY), null, "closing forgets it");
});

test("a session nobody wrote in is left out once it is an hour old, unless it is open", async () => {
  workerSessionIds = []; notWorkerSessionIds = ["kept", "w3"]; pinnedSessionIds = ["pw"];
  answerPatch = () => ({ status: 200, body: { ok: true } });
  const { unmount } = await showSessionsView();
  assert.ok(!recentTitles().includes("(no messages)"));
  unmount();
  await showSessionsView(mount({ selectedSessionId: "unused" }));
  assert.ok(recentTitles().includes("(no messages)"));
});

test("a running worker shows the live mark on the closed row; one waiting for the user's answer stays in the list", async () => {
  workerSessionIds = []; notWorkerSessionIds = ["kept", "w3"]; pinnedSessionIds = ["pw"];
  answerPatch = () => ({ status: 200, body: { ok: true } });
  await showSessionsView();
  assert.equal(workersCount(), "(2)");
  assert.equal(workersMark(), null);
  assert.deepEqual(recentTitles(), ["Kept listed", "Chat about Orca", "Marked worker"]);

  deliverRunning(["w1"]);
  await waitFor(() => assert.equal(workersMark()?.getAttribute("data-running"), "true"));
  assert.match(workersMark().getAttribute("aria-label"), /1 running/);
  assert.deepEqual(recentTitles(), ["Kept listed", "Chat about Orca", "Marked worker"], "the running worker stays folded");

  // A blocking question waits for the user: that worker must stay in view.
  deliverRunning([{ id: "w1", cwd: PROJECT, awaitingInput: true }, { id: "w2", cwd: PROJECT }]);
  await waitFor(() => assert.deepEqual(recentTitles(), ["Kept listed", "Chat about Orca", "Marked worker", "Worker one"]));
  assert.equal(workersCount(), "(1)");
  assert.equal(workersMark().getAttribute("data-running"), "true", "the other one still runs");

  deliverRunning([]);
  await waitFor(() => assert.deepEqual(recentTitles(), ["Kept listed", "Chat about Orca", "Marked worker"]));
  assert.equal(workersCount(), "(2)", "answered, it folds again");
  assert.equal(workersMark().getAttribute("data-running"), "false", "finished in the background: a quiet mark, not a live one");
});

test("opening a worker session opens its row once; the toggle then works while that session stays open", async () => {
  workerSessionIds = []; notWorkerSessionIds = ["kept", "w3"]; pinnedSessionIds = ["pw"];
  answerPatch = () => ({ status: 200, body: { ok: true } });
  const selection = {};
  function Selection({ initial }) {
    const [selected, setSelected] = React.useState(initial);
    selection.pick = setSelected;
    return sidebar({ selectedSessionId: selected });
  }
  render(React.createElement(Selection, { initial: "w2" }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Sessions" })); });
  await waitFor(() => assert.ok(recentTitles().length > 0));
  assert.equal(workersHeader().getAttribute("aria-expanded"), "true");
  assert.deepEqual(rowTitles(workersRow()), ["Worker two", "Worker one"]);
  assert.ok(workersRow().querySelector('[aria-current="true"]').textContent.startsWith("Worker two"));
  const user = userEvent.setup();
  await user.click(workersHeader());
  assert.equal(workersHeader().getAttribute("aria-expanded"), "false", "the open worker does not override the toggle");
  assert.equal(localStorage.getItem(OPEN_KEY), null, "closed, and remembered as the browser's choice");
  // Choosing another worker opens the row once; it can be closed again right away.
  await act(async () => { selection.pick("w1"); });
  assert.equal(workersHeader().getAttribute("aria-expanded"), "true");
  await user.click(workersHeader());
  assert.equal(workersHeader().getAttribute("aria-expanded"), "false", "closed again for the newly chosen worker");
  // Choosing a session that is not a worker leaves the row as the browser remembers it.
  await act(async () => { selection.pick("chat"); });
  assert.equal(workersHeader().getAttribute("aria-expanded"), "false");
});

test("the row menu marks a chat as a worker and a worker as not one, writing each mark to the server", async () => {
  workerSessionIds = ["w3"]; notWorkerSessionIds = ["kept"]; pinnedSessionIds = ["pw"];
  answerPatch = (body, path) => {
    const id = path.split("/").pop();
    (body.worker ? workerSessionIds : notWorkerSessionIds).push(id);
    return { status: 200, body: { ok: true, worker: body.worker } };
  };
  await showSessionsView();
  assert.equal(workersCount(), "(3)");

  await clickMenuItem("Chat about Orca", "Mark as worker");
  assert.deepEqual(writes, [{ worker: true }], "the mark is stored beside the pins");
  assert.deepEqual(recentTitles(), ["Kept listed"], "it leaves the list at once");
  assert.equal(workersCount(), "(4)");

  await userEvent.setup().click(workersHeader());
  // A worker's menu offers the other direction.
  await clickMenuItem("Worker one", "Not a worker");
  assert.deepEqual(writes[1], { worker: false });
  assert.equal(workersCount(), "(3)");
  assert.deepEqual(recentTitles(), ["Kept listed", "Worker one"]);
  assert.deepEqual([workerSessionIds, notWorkerSessionIds], [["w3", "chat"], ["kept", "w1"]]);
});

test("a refused mark comes back with a notice, and the list is read again", async () => {
  workerSessionIds = []; notWorkerSessionIds = ["kept", "w3"]; pinnedSessionIds = ["pw"];
  let refusePatch;
  answerPatch = () => new Promise((resolve) => { refusePatch = () => resolve({ status: 500, body: {} }); });
  await showSessionsView();
  await clickMenuItem("Chat about Orca", "Mark as worker");
  assert.equal(workersCount(), "(3)", "shown at once");
  assert.deepEqual(recentTitles(), ["Kept listed", "Marked worker"]);
  await act(async () => { refusePatch(); });
  await waitFor(() => assert.equal(workersCount(), "(2)"), "the rollback puts it back");
  await waitFor(() => assert.ok(recentTitles().includes("Chat about Orca")));
  await waitFor(() => assert.ok(document.body.textContent.includes("Could not update the worker mark")));
});

test("a search still finds workers in the list, and the Workers row steps aside", async () => {
  workerSessionIds = ["w3"]; notWorkerSessionIds = ["kept"]; pinnedSessionIds = ["pw"];
  answerPatch = () => ({ status: 200, body: { ok: true } });
  await showSessionsView();
  assert.ok(workersRow());
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Search sessions" }));
  await user.type(screen.getByRole("textbox", { name: "Search sessions" }), "Worker");
  await waitFor(() => assert.deepEqual([...recentTitles()].sort(), ["Marked worker", "Pinned worker", "Worker one", "Worker two"]));
  assert.equal(workersRow(), null, "results read as one list, pinned ones in place");
});

test("the Workspaces view folds each workspace's workers under its own sessions", async () => {
  workerSessionIds = ["w3"]; notWorkerSessionIds = ["kept"]; pinnedSessionIds = ["pw"];
  answerPatch = () => ({ status: 200, body: { ok: true } });
  localStorage.setItem("omp-web:expanded-projects", JSON.stringify([PROJECT]));
  await mount();
  await screen.findByText("Chat about Orca");
  const projectSessions = [...document.querySelectorAll(".sidebar-project")].find((section) => !section.matches(".sidebar-pinned-sessions, .sidebar-workers")).querySelector(".sidebar-project-sessions");
  await waitFor(() => assert.deepEqual(rowTitles(projectSessions), LISTED));
  const nested = within(projectSessions).getByRole("button", { name: /Workers/ });
  assert.match(nested.textContent, /\(3\)/);
  assert.equal(nested.getAttribute("aria-expanded"), "false");
  assert.equal(workersRow(), null, "no second row at the top");
  assert.equal(document.querySelector(".sidebar-project-activity"), null, "an idle workspace shows no mark");

  deliverRunning(["w1"]);
  await waitFor(() => assert.equal(document.querySelector(".sidebar-project-activity")?.getAttribute("data-running"), "true", "a running worker lights up its workspace"));
  assert.deepEqual(rowTitles(projectSessions), LISTED, "and stays folded");
  await userEvent.setup().click(nested);
  assert.equal(nested.getAttribute("aria-expanded"), "true");
  assert.deepEqual(rowTitles(projectSessions), [...LISTED, "Marked worker", "Worker two", "Worker one"]);
});

test("the Workers row is a button: Enter opens it", async () => {
  workerSessionIds = []; notWorkerSessionIds = ["kept", "w3"]; pinnedSessionIds = ["pw"];
  answerPatch = () => ({ status: 200, body: { ok: true } });
  await showSessionsView();
  workersHeader().focus();
  await userEvent.setup().keyboard("{Enter}");
  assert.equal(workersHeader().getAttribute("aria-expanded"), "true");
  assert.deepEqual(rowTitles(workersRow()), ["Worker two", "Worker one"]);
});

test("a list without marks (an older server) still folds the workers detected from their first message", async () => {
  workerSessionIds = undefined; notWorkerSessionIds = undefined; pinnedSessionIds = ["pw"];
  answerPatch = () => ({ status: 200, body: { ok: true } });
  await showSessionsView();
  assert.equal(workersCount(), "(3)", "both orders and Orca's prompt");
  assert.deepEqual(recentTitles(), ["Chat about Orca", "Marked worker"], "nothing says the plain chat is a worker");
});
