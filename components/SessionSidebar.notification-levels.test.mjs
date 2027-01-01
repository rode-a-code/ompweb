import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, before } from "node:test";
import React from "react";
const { act, cleanup, fireEvent, render, screen, waitFor, within } = await import("@testing-library/react/pure.js");
const { default: userEvent } = await import("@testing-library/user-event");

// Notification levels in the sidebar: the row menu group, the crossed-out bell
// of a row set to off, and a session's Default naming its workspace's level.

const { SessionSidebar } = await import("./SessionSidebar.tsx");
const { ToastProvider } = await import("./ui/toast.tsx");
const { DEFAULT_SESSION_CATEGORIES } = await import("../lib/session-categories.ts");
const { resetSessionCategoryStoreForTests } = await import("../lib/session-category-store.ts");
const { resetNotificationLevelStoreForTests } = await import("../lib/notification-level-store.ts");
const { resetSessionListStoreForTests } = await import("../lib/session-list-store.ts");
const { withNotificationLevel, withWorkspaceNotificationLevel } = await import("../lib/notification-levels.ts");
const { workspaceMarkKeys } = await import("../lib/workspace-mark.ts");

const PROJECT = "C:/example/proj";
const project = { path: PROJECT };
const workspaceKeys = workspaceMarkKeys(project);

function session(id, name, minutesAgo) {
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return { path: `${PROJECT}/${id}.jsonl`, id, cwd: PROJECT, projectRoot: PROJECT, name, created: at, modified: at, messageCount: 2, firstMessage: "hello" };
}
const SESSIONS = [session("a", "Alpha", 1), session("b", "Beta", 2), session("c", "Gamma", 3)];

let levels;
let answerPatch;
const writes = [];
const inflight = new Set();
function settle(response) {
  const promise = Promise.resolve(response);
  inflight.add(promise);
  void promise.then(() => setTimeout(() => inflight.delete(promise), 0));
  return promise;
}

before(() => {
  globalThis.Worker = function Worker() { return { onmessage: null, onerror: null, postMessage() {} }; };
  window.HTMLElement.prototype.scrollIntoView = () => {};
  globalThis.fetch = (url, init = {}) => {
    const path = String(url).split("?")[0];
    if (path === "/api/sessions") {
      return settle(Response.json({
        sessions: SESSIONS, runningSessionIds: [], runningSessions: [], pinnedSessionIds: [],
        categories: DEFAULT_SESSION_CATEGORIES, sessionCategories: {}, notificationLevels: levels,
      }));
    }
    if (path === "/api/projects") return settle(Response.json({ projects: [project] }));
    if (path === "/api/notification-levels" && init.method === "PATCH") {
      const body = JSON.parse(init.body);
      writes.push(body);
      if (answerPatch) return settle(answerPatch(body));
      levels = body.sessionId
        ? withNotificationLevel(levels, body.sessionId, body.level)
        : withWorkspaceNotificationLevel(levels, body.workspaces, body.level);
      return settle(Response.json(levels));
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
  resetNotificationLevelStoreForTests();
  resetSessionCategoryStoreForTests();
  resetSessionListStoreForTests();
  writes.length = 0;
  answerPatch = undefined;
});

async function showSessionsView() {
  const ui = render(React.createElement(ToastProvider, null, React.createElement(SessionSidebar, {
    selectedSessionId: null, onSelectSession: () => {}, addProjectOpen: false, setAddProjectOpen: () => {},
    onOpenArchive: () => {}, skipInitialProjectSelection: true, usageVisible: false,
  })));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Sessions" })); });
  await screen.findByText("Gamma");
  return ui;
}
const rowOf = (title) => [...document.querySelectorAll(".session-item-row")].find((row) => row.textContent.includes(title));
const offBellOf = (row) => within(row).queryByRole("img", { name: "Notifications off" });
const openSessionMenu = async (title) => {
  const user = userEvent.setup();
  await user.click(within(rowOf(title)).getByRole("button", { name: "Project actions" }));
  return user;
};

test("the session menu offers four notification levels and setting Off marks the row and sends the session patch", async () => {
  levels = { sessions: {}, workspaces: {} };
  await showSessionsView();
  assert.equal(offBellOf(rowOf("Beta")), null);

  const user = await openSessionMenu("Beta");
  const group = await screen.findByRole("group", { name: "Notifications" });
  assert.deepEqual(within(group).getAllByRole("menuitemradio").map((item) => item.textContent), ["Default", "All", "Only questions and errors", "Off"]);
  assert.equal(within(group).getByRole("menuitemradio", { name: "Default" }).getAttribute("aria-checked"), "true");
  await user.click(within(group).getByRole("menuitemradio", { name: "Off" }));

  await waitFor(() => assert.deepEqual(writes, [{ sessionId: "b", level: "off" }]));
  assert.ok(offBellOf(rowOf("Beta")));
  assert.equal(offBellOf(rowOf("Alpha")), null);

  await openSessionMenu("Beta");
  const reopened = await screen.findByRole("group", { name: "Notifications" });
  assert.equal(within(reopened).getByRole("menuitemradio", { name: "Off" }).getAttribute("aria-checked"), "true");
});

test("a workspace set to Off marks its row, names the level in a session's Default, and silences that session with its own bell", async () => {
  levels = { sessions: {}, workspaces: {} };
  render(React.createElement(ToastProvider, null, React.createElement(SessionSidebar, {
    selectedSessionId: null, onSelectSession: () => {}, addProjectOpen: false, setAddProjectOpen: () => {},
    onOpenArchive: () => {}, skipInitialProjectSelection: true, usageVisible: false,
  })));
  const header = await waitFor(() => {
    const found = document.querySelector(".sidebar-project-header");
    assert.ok(found);
    return found;
  });
  const user = userEvent.setup();
  await user.click(within(header).getByRole("button", { name: "Actions" }));
  const group = await screen.findByRole("group", { name: "Notifications" });
  await user.click(within(group).getByRole("menuitemradio", { name: "Off" }));

  await waitFor(() => assert.deepEqual(writes, [{ workspaces: workspaceKeys, level: "off" }]));
  assert.ok(offBellOf(header), "the workspace row carries the crossed-out bell");

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Sessions" })); });
  await screen.findByText("Gamma");
  assert.ok(offBellOf(rowOf("Beta")), "a session in the workspace shows it is off");
  await openSessionMenu("Beta");
  const sessionGroup = await screen.findByRole("group", { name: "Notifications" });
  assert.equal(within(sessionGroup).getByRole("menuitemradio", { name: "Default (workspace: Off)" }).getAttribute("aria-checked"), "true");
});

test("a session set to All overrides its workspace's Off and its own bell disappears", async () => {
  levels = withWorkspaceNotificationLevel({ sessions: {}, workspaces: {} }, workspaceKeys, "off");
  await showSessionsView();
  assert.ok(offBellOf(rowOf("Beta")));

  const user = await openSessionMenu("Beta");
  const group = await screen.findByRole("group", { name: "Notifications" });
  await user.click(within(group).getByRole("menuitemradio", { name: "All" }));
  await waitFor(() => assert.deepEqual(writes, [{ sessionId: "b", level: "all" }]));
  assert.equal(offBellOf(rowOf("Beta")), null);
  assert.ok(offBellOf(rowOf("Alpha")));
});

test("a refused level change is taken back and reported", async () => {
  levels = { sessions: {}, workspaces: {} };
  let refuse;
  answerPatch = () => new Promise((resolve) => { refuse = () => resolve(new Response("{}", { status: 500 })); });
  await showSessionsView();
  const user = await openSessionMenu("Beta");
  const group = await screen.findByRole("group", { name: "Notifications" });
  await user.click(within(group).getByRole("menuitemradio", { name: "Off" }));
  assert.ok(offBellOf(rowOf("Beta")), "shown at once");
  await act(async () => { refuse(); });
  await waitFor(() => assert.equal(offBellOf(rowOf("Beta")), null));
  await waitFor(() => assert.ok(document.body.textContent.includes("Could not save the notification level.")));
});
