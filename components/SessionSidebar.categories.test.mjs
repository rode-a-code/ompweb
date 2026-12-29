import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, before } from "node:test";
import React from "react";
const { act, cleanup, fireEvent, render, screen, waitFor, within } = await import("@testing-library/react/pure.js");
const { default: userEvent } = await import("@testing-library/user-event");

// Session categories in the sidebar: the badge, setting it from the row menu,
// and filtering by it.

const { SessionSidebar } = await import("./SessionSidebar.tsx");
const { SessionCategoryEditor } = await import("./SessionCategories.tsx");
const { ToastProvider } = await import("./ui/toast.tsx");
const { DEFAULT_SESSION_CATEGORIES } = await import("../lib/session-categories.ts");
const { resetSessionCategoryStoreForTests } = await import("../lib/session-category-store.ts");

const PROJECT = "/work/proj";

function session(id, name, minutesAgo) {
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return { path: `${PROJECT}/${id}.jsonl`, id, cwd: PROJECT, projectRoot: PROJECT, name, created: at, modified: at, messageCount: 2, firstMessage: "hello" };
}
const SESSIONS = [session("a", "Alpha", 1), session("b", "Beta", 2), session("c", "Gamma", 3)];

let assignments;
let pinnedSessionIds;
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
      return settle(Response.json({ sessions: SESSIONS, runningSessionIds: [], runningSessions: [], pinnedSessionIds, categories: DEFAULT_SESSION_CATEGORIES, sessionCategories: assignments }));
    }
    if (path === "/api/projects") return settle(Response.json({ projects: [{ path: PROJECT }] }));
    if (path === "/api/session-categories" && !init.method) return settle(Response.json({ categories: DEFAULT_SESSION_CATEGORIES, sessions: assignments }));
    if (init.method === "PATCH") {
      const body = JSON.parse(init.body);
      writes.push([path, body]);
      return settle(answerPatch(path.split("/").pop(), body.category));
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
  resetSessionCategoryStoreForTests();
  writes.length = 0;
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
const badgeOf = (title) => rowOf(title).querySelector("button.category-badge");
const titles = () => [...document.querySelectorAll(".session-item-button")].map((row) => row.querySelector("span").textContent);

async function chooseInRowMenu(title, label) {
  const user = userEvent.setup();
  await user.click(within(rowOf(title)).getByRole("button", { name: "Project actions" }));
  await user.click(await screen.findByRole("menuitemradio", { name: label }));
}

test("the row menu and the badge set and clear a category", async () => {
  assignments = {}; pinnedSessionIds = ["a"];
  answerPatch = (id, category) => {
    // The server keeps what it accepted, and the list read after the write says so.
    assignments = { ...assignments, [id]: category };
    if (category === null) delete assignments[id];
    return Response.json({ ok: true });
  };
  await showSessionsView();

  await chooseInRowMenu("Beta", "Side");
  assert.deepEqual(writes, [["/api/sessions/b", { category: "side" }]]);
  assert.equal(badgeOf("Beta").textContent, "S");
  assert.equal(badgeOf("Beta").getAttribute("aria-label"), "Category: Side");
  assert.equal(badgeOf("Gamma"), null);

  // The badge opens the same choice; a pinned row updates like any other.
  await chooseInRowMenu("Alpha", "Productive");
  const user = userEvent.setup();
  await user.click(badgeOf("Alpha"));
  await user.click(await screen.findByRole("menuitemradio", { name: "Research" }));
  assert.equal(badgeOf("Alpha").textContent, "R");
  await user.click(badgeOf("Alpha"));
  await user.click(await screen.findByRole("menuitemradio", { name: "None" }));
  assert.equal(badgeOf("Alpha"), null);
  assert.deepEqual(writes.at(-1), ["/api/sessions/a", { category: null }]);
});

test("a row updates when the list changes only its category", async () => {
  assignments = { b: "side" }; pinnedSessionIds = [];
  await showSessionsView();
  assert.equal(badgeOf("Beta").textContent, "S");
  assignments = { b: "research" };
  await act(async () => { window.dispatchEvent(new window.Event("online")); });
  await waitFor(() => assert.equal(badgeOf("Beta").textContent, "R"));
});

test("a refused category is taken back with a notice", async () => {
  assignments = { b: "side" }; pinnedSessionIds = [];
  let refuse;
  answerPatch = () => new Promise((resolve) => { refuse = () => resolve(new Response("{}", { status: 500 })); });
  await showSessionsView();
  await chooseInRowMenu("Beta", "Research");
  assert.equal(badgeOf("Beta").textContent, "R", "shown at once");
  await act(async () => { refuse(); });
  await waitFor(() => assert.equal(badgeOf("Beta").textContent, "S"));
  await waitFor(() => assert.ok(document.body.textContent.includes("Could not save the category.")));
});

test("deleting a category asks first when the server says sessions use it, even before any list loaded here", async () => {
  assignments = { b: "side" };
  render(React.createElement(ToastProvider, null, React.createElement(SessionCategoryEditor)));
  const remove = await screen.findByRole("button", { name: "Delete Side" });
  await waitFor(() => assert.equal(remove.matches(":disabled"), false));
  // Marked on another device after the editor read the list.
  assignments = { b: "side", c: "side" };
  await userEvent.setup().click(remove);
  assert.ok(await screen.findByText("Sessions using it: 2. They will have no category."));
});

test("the filter takes several categories and No category, is named under the header, remembered, and cleared by Show all", async () => {
  assignments = { a: "productive", b: "side" }; pinnedSessionIds = [];
  const ui = await showSessionsView();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Filter sessions" }));
  await user.click(await screen.findByRole("menuitemcheckbox", { name: "Productive" }));
  assert.deepEqual(titles(), ["Alpha"]);
  // The menu stays open for the next choice.
  await user.click(screen.getByRole("menuitemcheckbox", { name: "No category" }));
  assert.deepEqual(titles(), ["Alpha", "Gamma"]);

  ui.unmount();
  await showSessionsView();
  assert.deepEqual(titles(), ["Alpha", "Gamma"]);
  assert.equal(screen.getByRole("button", { name: "Filter sessions" }).title, "Showing: Productive, No category");
  await user.click(screen.getByRole("button", { name: "Show all" }));
  assert.deepEqual(titles(), ["Alpha", "Beta", "Gamma"]);
  assert.equal(screen.queryByRole("button", { name: "Show all" }), null);
});

test("the filter narrows the Pinned group, its count included, and hides it when nothing there matches", async () => {
  assignments = { a: "side", b: "productive", c: "side" }; pinnedSessionIds = ["c", "b", "a"];
  await showSessionsView();
  const user = userEvent.setup();
  const pinned = () => document.querySelector(".sidebar-pinned-sessions");
  await user.click(screen.getByRole("button", { name: "Filter sessions" }));
  await user.click(await screen.findByRole("menuitemcheckbox", { name: "Side" }));
  assert.deepEqual(titles(), ["Gamma", "Alpha"], "pin order, without the hidden pin");
  assert.equal(pinned().querySelector(".sidebar-project-header span:nth-of-type(2)").textContent, "2");

  // Moving a shown row past its shown neighbour jumps the hidden pin too.
  answerPatch = () => Response.json({ ok: true });
  await user.keyboard("{Escape}");
  await user.click(within(rowOf("Alpha")).getByRole("button", { name: "Project actions" }));
  await user.click(await screen.findByRole("menuitem", { name: /Move up/ }));
  assert.deepEqual(writes, [["/api/sessions/a", { pinned: true, pinBefore: "c" }]]);

  await user.click(screen.getByRole("button", { name: "Filter sessions" }));
  await user.click(await screen.findByRole("menuitemcheckbox", { name: "Side" }));
  await user.click(screen.getByRole("menuitemcheckbox", { name: "Research" }));
  assert.equal(pinned(), null);
});
