import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test, { afterEach } from "node:test";
import React from "react";
const { act, cleanup, render } = await import("@testing-library/react/pure.js");

const { ChatLiveTail } = await import("./ChatWindow-live-tail.tsx");
afterEach(cleanup);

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
