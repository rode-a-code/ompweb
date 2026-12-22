import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test from "node:test";
import React from "react";

const { act, cleanup, fireEvent, render } = await import("@testing-library/react/pure.js");
const { SessionTabs } = await import("./SessionTabs.tsx");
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
