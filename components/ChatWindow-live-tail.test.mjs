import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test, { afterEach } from "node:test";
import React from "react";
const { act, cleanup, fireEvent, render, renderHook } = await import("@testing-library/react/pure.js");

const { ChatLiveTail } = await import("./ChatWindow-live-tail.tsx");
const { useFollowBottom } = await import("../hooks/useFollowBottom.ts");
afterEach(() => {
  cleanup();
  document.body.textContent = "";
});

test("the status line names the activity, counts steps and ticks, after a prompt omp has not echoed yet", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 10_000_000 });
  const { container } = render(React.createElement(ChatLiveTail, {
    status: { label: "Running bash: npm test", steps: 14, startedAt: 10_000_000 - 190_000, extras: [] },
    held: React.createElement("div", { "data-held-message": "sending" }, "prompt"),
    deferredBash: [],
    pendingBash: null,
    sessionId: "s",
  }));
  const row = container.querySelector("[data-status-row]");
  assert.equal(row.textContent, "Running bash: npm test14 steps · 3m 10s");
  assert.ok(container.querySelector("[data-held-message]").compareDocumentPosition(row) & 4, "the held prompt precedes the status line");
  act(() => t.mock.timers.tick(2_000));
  assert.equal(row.textContent, "Running bash: npm test14 steps · 3m 12s");
});

test("while the running turn has steps to fold, its steps and time are a button: the time ticks in it, unannounced", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 10_000_000 });
  const status = { label: "Thinking", steps: 9, startedAt: 10_000_000 - 11_000, extras: [] };
  const tail = (fold) => React.createElement(ChatLiveTail, { status, fold, deferredBash: [], pendingBash: null, sessionId: "s" });
  const toggles = [];
  const { container, rerender } = render(tail({ expanded: true, onToggle: () => toggles.push("close") }));
  const row = container.querySelector("[data-status-row]");
  const button = row.querySelector("button.chat-status-toggle");
  assert.ok(button, "the steps and time are a button");
  assert.equal(row.textContent, "Thinking9 steps · 11s");
  assert.equal(button.getAttribute("aria-expanded"), "true");
  assert.equal(button.getAttribute("title"), "Collapse process details");
  assert.equal(button.getAttribute("aria-live"), "off", "a second passing is not announced");
  fireEvent.click(button);
  assert.deepEqual(toggles, ["close"]);
  act(() => t.mock.timers.tick(2_000));
  assert.equal(row.textContent, "Thinking9 steps · 13s");
  assert.equal(row.querySelector("button"), button, "a second re-renders the time's own leaf, not the button");

  // Closed: the same button now offers to open the turn.
  rerender(tail({ expanded: false, onToggle: () => toggles.push("open") }));
  assert.equal(row.querySelector("button"), button);
  assert.equal(button.getAttribute("aria-expanded"), "false");
  assert.equal(button.getAttribute("title"), "Expand process details");
  fireEvent.click(button);
  assert.deepEqual(toggles, ["close", "open"]);

  // Nothing to fold: plain text again, still ticking.
  rerender(tail(null));
  assert.equal(row.querySelector("button"), null);
  assert.equal(row.textContent, "Thinking9 steps · 13s");
  act(() => t.mock.timers.tick(1_000));
  assert.equal(row.textContent, "Thinking9 steps · 14s");
});

/** A 500 px chat scroller whose content is `height` px tall, clamped as a browser clamps it. */
function scroller(height) {
  let observed;
  globalThis.ResizeObserver = class {
    constructor(callback) { observed = callback; }
    observe() {}
    disconnect() {}
  };
  const element = document.body.appendChild(document.createElement("div"));
  let content = height;
  let top = 0;
  const clamp = (value) => Math.max(0, Math.min(value, content - 500));
  Object.defineProperties(element, {
    scrollTop: { get: () => clamp(top), set: (value) => { top = clamp(value); }, configurable: true },
    scrollHeight: { get: () => Math.max(content, 500), configurable: true },
    clientHeight: { value: 500, configurable: true },
  });
  return { element, resize(next) { content = next; top = clamp(top); act(() => observed()); } };
}

test("in the scroller, the status row's button keeps a reader at the end following, closing the run or opening it", () => {
  const view = scroller(2000);
  const ref = { current: view.element };
  const hook = renderHook(() => useFollowBottom(ref, "s"));
  const status = { label: "Running bash", steps: 3, startedAt: null, extras: [] };
  const tail = (expanded) => React.createElement(ChatLiveTail, { status, fold: { expanded, onToggle() {} }, deferredBash: [], pendingBash: null, sessionId: "s" });
  const { container, rerender } = render(tail(true), { container: view.element });
  const button = container.querySelector(".chat-status-toggle");
  act(() => { fireEvent.click(button); });
  assert.equal(hook.result.current.following, true, "a close is not a disclosure the reader opens");
  view.resize(1700);
  assert.equal(hook.result.current.following, true, "the rows gone, the reader is still at the end");
  assert.equal(view.element.scrollTop, 1200);

  // Opened again, the rows come in above the row: the reader stays with the end, not inside what opened.
  rerender(tail(false));
  act(() => { fireEvent.click(button); });
  assert.equal(hook.result.current.following, true);
  view.resize(2300);
  assert.equal(hook.result.current.following, true);
  assert.equal(view.element.scrollTop, 1800, "the status row stays the end of the chat");
});

test("no status line when nothing runs; !command output follows the run", () => {
  const { container, rerender } = render(React.createElement(ChatLiveTail, { status: null, deferredBash: [], pendingBash: null, sessionId: "s" }));
  assert.equal(container.querySelector("[data-status-row]"), null);
  rerender(React.createElement(ChatLiveTail, {
    status: { label: "Thinking", steps: 0, startedAt: null, extras: ["2 subagents"] },
    deferredBash: [],
    pendingBash: { command: "ls -a", excludeFromContext: false },
    sessionId: "s",
  }));
  const row = container.querySelector("[data-status-row]");
  assert.equal(row.textContent, "Thinking · 2 subagents");
  assert.match(container.textContent.slice(row.textContent.length), /ls -a/);
});
