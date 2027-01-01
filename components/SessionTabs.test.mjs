import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test from "node:test";
import React from "react";

const { act, cleanup, fireEvent, render } = await import("@testing-library/react/pure.js");
const { moveSessionTab, SessionTabs } = await import("./SessionTabs.tsx");
const { publishSessionList, resetSessionListStoreForTests } = await import("../lib/session-list-store.ts");

const sessions = [
  { id: "s1", path: "/a", cwd: "/a", name: "First session", created: "2026-01-01", modified: "2026-01-01", messageCount: 3, firstMessage: "first" },
  { id: "s2", path: "/b", cwd: "/b", name: "", created: "2026-01-01", modified: "2026-01-01", messageCount: 1, firstMessage: "second prompt" },
];

// The tabs never fetch: the sidebar publishes the list into the shared store.
function stubFetch(t) {
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return Response.json({});
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  return requests;
}

function renderTabs(t, props = {}) {
  const requests = stubFetch(t);
  resetSessionListStoreForTests();
  const selected = [];
  const closed = [];
  const view = render(React.createElement(SessionTabs, {
    tabs: [{ id: "s1" }, { id: "s2" }],
    selectedId: "s1",
    onSelect: (session) => selected.push(session.id),
    onClose: (tab, next) => closed.push({ tab: tab.id, next: next?.id ?? null }),
    onMove: () => {},
    ...props,
  }));
  t.after(() => {
    cleanup();
    resetSessionListStoreForTests();
  });
  return { view, selected, closed, requests };
}

const publishLive = () => act(async () => {
  publishSessionList({
    sessions,
    runningSessionIds: ["s2"],
    runningSessions: [{ id: "s2", cwd: "/b", awaitingInput: true }],
    source: "live",
  });
});

test("session tabs show titles, mark the running one, and switch on click", async (t) => {
  const { view, selected } = renderTabs(t);
  await publishLive();
  const tabs = view.getAllByRole("tab");
  assert.deepEqual(tabs.map((tab) => tab.textContent), ["First session", "second prompt"]);
  assert.equal(tabs[0].getAttribute("aria-selected"), "true");
  assert.equal(tabs[1].getAttribute("aria-selected"), "false");
  // s2 is running and waiting for input: its tab carries the indicator dot.
  assert.ok(tabs[1].querySelector("span[aria-hidden]"), "the running tab must show its indicator");
  assert.match(tabs[1].getAttribute("title"), /Waiting for input|sessionTabs\.awaitingInput/);
  fireEvent.click(tabs[1]);
  assert.deepEqual(selected, ["s2"]);
});

test("closing the selected tab offers its neighbour", async (t) => {
  const { view, closed } = renderTabs(t);
  await publishLive();
  const closeButtons = [...view.container.querySelectorAll("button")].filter((button) => (button.getAttribute("aria-label") ?? "").match(/Close|sessionTabs\.closeTab/));
  assert.equal(closeButtons.length, 2, "each tab needs a close button");
  fireEvent.click(closeButtons[0]);
  assert.deepEqual(closed, [{ tab: "s1", next: "s2" }]);
});

test("the tabs never request the session list, even over a long stretch of time", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { requests } = renderTabs(t);
  await publishLive();
  await act(async () => { t.mock.timers.tick(5 * 60_000); });
  assert.deepEqual(requests, [], "the sidebar is the only /api/sessions fetcher");
});

test("tabs follow the published list: cached rows show titles but no running state, live frames add it", async (t) => {
  const { view } = renderTabs(t);
  await act(async () => { publishSessionList({ sessions, source: "cache", fetchedAt: 1 }); });
  let tabs = view.getAllByRole("tab");
  assert.deepEqual(tabs.map((tab) => tab.textContent), ["First session", "second prompt"]);
  assert.equal(tabs[1].querySelector("span[aria-hidden]"), null, "a cached list never shows a running dot");
  await act(async () => { publishSessionList({ runningSessionIds: ["s2"], runningSessions: [{ id: "s2", cwd: "/b" }] }); });
  tabs = view.getAllByRole("tab");
  assert.ok(tabs[1].querySelector("span[aria-hidden]"), "a running frame marks the tab");
  await act(async () => { publishSessionList({ runningSessionIds: [], runningSessions: [] }); });
  tabs = view.getAllByRole("tab");
  assert.equal(tabs[1].querySelector("span[aria-hidden]"), null, "the dot goes when the run ends");
});

test("no tabs renders nothing", async (t) => {
  const { view } = renderTabs(t, { tabs: [], selectedId: null });
  await publishLive();
  assert.equal(view.container.innerHTML, "");
});

/** The strip over a tab array it can reorder, as the shell holds it. jsdom has no layout: tabs are 100px wide, 4px apart. */
async function renderReorderable(t, ids = ["s1", "s2", "s3"]) {
  const place = (node) => Array.prototype.indexOf.call(node.parentElement?.children ?? [], node) * 104;
  Object.defineProperty(window.HTMLElement.prototype, "offsetLeft", { configurable: true, get() { return place(this); } });
  Object.defineProperty(window.HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 100 });
  stubFetch(t);
  resetSessionListStoreForTests();
  const selected = [];
  const state = {};
  function Shell() {
    const [tabs, setTabs] = React.useState(() => ids.map((id) => ({ id })));
    state.order = tabs.map((tab) => tab.id);
    state.setTabs = setTabs;
    return React.createElement(SessionTabs, {
      tabs,
      selectedId: "s1",
      onSelect: (session) => selected.push(session.id),
      onClose: () => {},
      onMove: (key, beforeKey) => setTabs((prev) => moveSessionTab(prev, key, beforeKey)),
    });
  }
  const view = render(React.createElement(Shell));
  t.after(() => {
    cleanup();
    resetSessionListStoreForTests();
    delete window.HTMLElement.prototype.offsetLeft;
    delete window.HTMLElement.prototype.offsetWidth;
  });
  await act(async () => {
    publishSessionList({
      sessions: ["s1", "s2", "s3", "s4"].map((id) => ({ ...sessions[0], id, name: id })),
      runningSessionIds: [],
      runningSessions: [],
      source: "live",
    });
  });
  const tab = (id) => view.getByRole("tab", { name: id });
  const shown = () => view.getAllByRole("tab").map((node) => node.textContent);
  const moved = () => [...view.container.querySelectorAll("[data-tab-key]")].filter((node) => node.style.transform).length;
  return { view, state, selected, tab, shown, moved };
}

const pointer = { pointerId: 1, button: 0, buttons: 1, clientY: 10 };
const press = (node, x, more) => fireEvent.pointerDown(node, { ...pointer, pointerType: "mouse", clientX: x, ...more });
const moveTo = (x, more) => fireEvent.pointerMove(window, { ...pointer, pointerType: "mouse", clientX: x, ...more });
const release = (x, more) => fireEvent.pointerUp(window, { ...pointer, pointerType: "mouse", clientX: x, buttons: 0, ...more });
/** The click a browser sends after a release (detail 1, unlike a keyboard click). */
const click = (node) => fireEvent.click(node, { detail: 1 });

test("dragging a tab moves it without switching to it; the others make room meanwhile", async (t) => {
  const { state, selected, tab, shown, moved } = await renderReorderable(t);
  press(tab("s1"), 50);
  moveTo(300);
  assert.equal(moved(), 3, "the dragged tab follows and both neighbours slide");
  release(300);
  click(tab("s1"));
  assert.deepEqual(state.order, ["s2", "s3", "s1"]);
  assert.deepEqual(shown(), ["s2", "s3", "s1"]);
  assert.equal(moved(), 0);
  assert.deepEqual(selected, [], "the click that ends a drag is swallowed");
  press(tab("s2"), 50);
  release(50);
  click(tab("s2"));
  assert.deepEqual(selected, ["s2"], "the next click counts again");
});

test("a press that barely moves is a click", async (t) => {
  const { state, selected, tab, moved } = await renderReorderable(t);
  press(tab("s2"), 150);
  moveTo(155);
  assert.equal(moved(), 0);
  release(155);
  click(tab("s2"));
  assert.deepEqual(selected, ["s2"]);
  assert.deepEqual(state.order, ["s1", "s2", "s3"]);
});

test("a finger drags only after resting on the tab; before that the strip may scroll", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { view, state, selected, tab, moved } = await renderReorderable(t);
  const finger = { pointerType: "touch" };
  const scrollBlocked = () => !fireEvent.touchMove(view.getByRole("tablist"));
  // A swipe: it moves before the long press.
  press(tab("s1"), 50, finger);
  await act(async () => { t.mock.timers.tick(200); });
  moveTo(110, finger);
  await act(async () => { t.mock.timers.tick(500); });
  assert.equal(scrollBlocked(), false);
  moveTo(300, finger);
  assert.equal(moved(), 0);
  release(300, finger);
  assert.deepEqual(state.order, ["s1", "s2", "s3"]);
  // A long press, then the drag.
  press(tab("s1"), 50, finger);
  await act(async () => { t.mock.timers.tick(350); });
  assert.equal(scrollBlocked(), true);
  assert.equal(fireEvent.contextMenu(tab("s1")), false, "no context menu under a drag");
  moveTo(160, finger);
  release(160, finger);
  click(tab("s1"));
  assert.deepEqual(state.order, ["s2", "s1", "s3"]);
  assert.deepEqual(selected, []);
});

test("Escape, pointercancel and a second finger put the old order back", async (t) => {
  const { state, selected, tab, moved } = await renderReorderable(t);
  const escapes = [];
  const listen = (event) => escapes.push(event.key);
  window.addEventListener("keydown", listen);
  t.after(() => window.removeEventListener("keydown", listen));
  const cancels = [
    () => fireEvent.keyDown(tab("s1"), { key: "Escape" }),
    () => fireEvent.pointerCancel(window, { pointerId: 1 }),
    () => press(tab("s3"), 250, { pointerId: 2, pointerType: "touch" }),
  ];
  for (const cancel of cancels) {
    press(tab("s1"), 50);
    moveTo(300);
    assert.equal(moved(), 3);
    await act(async () => { cancel(); });
    assert.equal(moved(), 0);
    moveTo(310);
    release(310);
    click(tab("s1"));
    assert.deepEqual(state.order, ["s1", "s2", "s3"]);
    assert.deepEqual(selected, []);
  }
  assert.deepEqual(escapes, [], "the Escape that cancels a drag reaches no other shortcut");
});

test("Alt+Shift+arrows move the focused tab, which keeps focus", async (t) => {
  const { state, tab } = await renderReorderable(t);
  const key = (id, name) => act(async () => { fireEvent.keyDown(tab(id), { key: name, altKey: true, shiftKey: true }); });
  tab("s2").focus();
  await key("s2", "ArrowLeft");
  assert.deepEqual(state.order, ["s2", "s1", "s3"]);
  assert.equal(document.activeElement, tab("s2"));
  await key("s2", "ArrowLeft");
  assert.deepEqual(state.order, ["s2", "s1", "s3"], "already first");
  await key("s2", "ArrowRight");
  await key("s2", "ArrowRight");
  assert.deepEqual(state.order, ["s1", "s3", "s2"]);
  assert.equal(document.activeElement, tab("s2"));
});

test("a tab the list does not know keeps its place, and tabs changing under a drag do not corrupt the order", async (t) => {
  const { state, tab, shown } = await renderReorderable(t, ["s1", "unseen", "s2", "s3"]);
  assert.deepEqual(shown(), ["s1", "s2", "s3"]);
  press(tab("s3"), 250);
  moveTo(0);
  release(0);
  assert.deepEqual(state.order, ["s3", "s1", "unseen", "s2"]);

  // One session opens mid-drag: it stays, and the drop still applies.
  press(tab("s3"), 50);
  moveTo(160);
  await act(async () => { state.setTabs((prev) => [...prev, { id: "s4" }]); });
  release(160);
  assert.deepEqual(state.order, ["s1", "unseen", "s3", "s2", "s4"]);

  // The dragged tab closes mid-drag: the drop does nothing.
  press(tab("s3"), 150);
  moveTo(300);
  await act(async () => { state.setTabs((prev) => prev.filter((entry) => entry.id !== "s3")); });
  release(300);
  assert.deepEqual(state.order, ["s1", "unseen", "s2", "s4"]);
});

test("the shell stores the new order", async (t) => {
  const { fakeIndexedDB } = await import("../tests/fake-indexeddb.mjs");
  const overrides = [
    [globalThis, "SharedWorker", class { port = { start() {}, postMessage() {} }; }],
    [globalThis, "fetch", async (url) => {
      const path = new URL(String(url), "https://omp.test").pathname;
      if (path === "/api/sessions") return Response.json({ sessions, runningSessionIds: [], runningSessions: [], pinnedSessionIds: [] });
      if (path === "/api/projects") return Response.json({ projects: [] });
      if (path === "/api/hosts") return Response.json({ hosts: [], pools: [] });
      return Response.json({}, { status: 404 });
    }],
    [globalThis, "ResizeObserver", class { observe() {} disconnect() {} }],
    [globalThis, "CSS", globalThis.CSS ?? { escape: (value) => value }],
    [globalThis, "indexedDB", fakeIndexedDB()],
    [window.HTMLElement.prototype, "scrollIntoView", () => {}],
    [document, "fonts", new window.EventTarget()],
    [window, "matchMedia", (media) => Object.assign(new window.EventTarget(), { matches: false, media })],
  ].map(([target, key, value]) => {
    const original = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, writable: true, value });
    return () => { if (original) Object.defineProperty(target, key, original); else delete target[key]; };
  });
  resetSessionListStoreForTests();
  localStorage.setItem("omp-web:session-tabs", JSON.stringify([{ id: "s1" }, { id: "s2" }]));
  t.after(async () => {
    await act(async () => { cleanup(); });
    overrides.forEach((restore) => restore());
    resetSessionListStoreForTests();
    localStorage.clear();
  });
  const { AppShell } = await import("./AppShell.tsx");
  const view = render(React.createElement(AppShell, { appName: "ompweb" }));
  const first = await view.findByRole("tab", { name: "First session" }, { timeout: 10_000 });
  await act(async () => { fireEvent.keyDown(first, { key: "ArrowRight", altKey: true, shiftKey: true }); });
  assert.deepEqual(JSON.parse(localStorage.getItem("omp-web:session-tabs")), [{ id: "s2" }, { id: "s1" }]);
});
