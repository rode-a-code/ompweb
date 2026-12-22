import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test from "node:test";
import React from "react";

const { act, cleanup, fireEvent, render } = await import("@testing-library/react/pure.js");
const { CommandPalette } = await import("./CommandPalette.tsx");
const { publishSessionList, resetSessionListStoreForTests } = await import("../lib/session-list-store.ts");

// cmdk measures and scrolls its list, and the theme hook reads the media query; jsdom has none of them.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
window.HTMLElement.prototype.scrollIntoView ??= () => {};
window.matchMedia ??= globalThis.matchMedia;

const sessions = [
  { id: "s1", path: "/a", cwd: "/a", name: "Refactor the parser", created: "2026-01-01", modified: new Date().toISOString(), messageCount: 3, firstMessage: "first" },
  { id: "s2", path: "/b", cwd: "/b", name: "Second chat", created: "2026-01-01", modified: new Date().toISOString(), messageCount: 1, firstMessage: "second prompt" },
];

function mountPalette(t, props = {}) {
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return Response.json({ sessions: [] });
  };
  resetSessionListStoreForTests();
  const selected = [];
  const view = render(React.createElement(CommandPalette, { initialOpen: true, onSelectSession: (session) => selected.push(session.id), onNewSession: () => {}, ...props }));
  t.after(() => {
    cleanup();
    resetSessionListStoreForTests();
    globalThis.fetch = originalFetch;
  });
  return { view, selected, requests };
}

test("the palette lists the sessions the sidebar published and never fetches them itself", async (t) => {
  const { view, selected, requests } = mountPalette(t);
  await act(async () => { publishSessionList({ sessions, source: "live" }); });
  assert.ok(view.baseElement.textContent.includes("Refactor the parser"));
  assert.deepEqual(requests, [], "the palette is not an /api/sessions fetcher");
  const item = [...view.baseElement.querySelectorAll("[cmdk-item]")].find((node) => node.textContent.includes("Refactor the parser"));
  assert.ok(item, "the published session is a palette item");
  fireEvent.click(item);
  assert.deepEqual(selected, ["s1"]);
});

test("cached rows are searchable at once and a live list replaces them", async (t) => {
  const { view } = mountPalette(t);
  await act(async () => { publishSessionList({ sessions: [sessions[0]], source: "cache", fetchedAt: 1 }); });
  assert.ok(view.baseElement.textContent.includes("Refactor the parser"));
  assert.ok(!view.baseElement.textContent.includes("Second chat"));
  await act(async () => { publishSessionList({ sessions: [sessions[1]], source: "live" }); });
  assert.ok(!view.baseElement.textContent.includes("Refactor the parser"), "the live list replaces the cached one wholesale");
  assert.ok(view.baseElement.textContent.includes("Second chat"));
});

test("an empty live list is still no request", async (t) => {
  const { requests } = mountPalette(t);
  await act(async () => { publishSessionList({ sessions: [], source: "live" }); });
  assert.deepEqual(requests, []);
});
