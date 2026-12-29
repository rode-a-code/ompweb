import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
const { act, cleanup, fireEvent, render } = await import("@testing-library/react/pure.js");

// The context panel's numbers: the session's whole files where the host sums them (`/api/sessions/[id]/usage`), else
// the loaded messages' numbers, labelled as such.

const { ContextDetailPanel } = await import("./ComposerPanels.tsx");

const loaded = {
  sessionFile: "/sessions/s1.jsonl", sessionId: "s1", sessionName: "s1",
  userMessages: 3, assistantMessages: 5, toolCalls: 7, toolResults: 6, totalMessages: 14,
  tokens: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, total: 1200 }, cost: 0.5,
};
const sums = (input, total, cost) => ({ input, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 0, total, cost });
const whole = {
  files: 4,
  messages: { user: 33, assistant: 57, toolCalls: 70, toolResults: 60, total: 150 },
  total: sums(9000, 12_000, 12.5),
  artifacts: sums(5000, 8000, 8),
  inherited: sums(100, 100, 1),
  complete: true,
};

const panel = (sessionStats = loaded) => React.createElement(ContextDetailPanel, { sessionStats });
/** Past the pause before each read. */
const readDone = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
/** One stat row: its label, then its value. */
const row = (label, value) => new RegExp(`${label}</span><span[^>]*>(?:<span[^>]*>)?${value.replace(/[$.]/g, "\\$&")}<`);

/** The panel over `sessionStats`, with the usage route answering `body` (`status`); `asked` lists what it requested. */
function mount(body, status = 200) {
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return Response.json(body, { status });
  };
  return { asked, view: render(panel()) };
}

test("the panel shows the session's whole-file totals, with what the subagents and the inherited history spent of them", async () => {
  const { asked, view } = mount(whole);
  try {
    // No number to take back until the route answered: the loaded ones are a fraction of a compacted session's.
    const loadingHtml = view.container.innerHTML;
    assert.match(loadingHtml, /Reading the whole session/);
    assert.ok(view.container.querySelector('[data-usage-spinner="true"]'), "a spinner shows the read is working");
    assert.ok(view.container.querySelectorAll("[data-usage-pending]").length >= 5, "each unknown value is a placeholder");
    assert.doesNotMatch(loadingHtml, /Cost<\/span><span[^>]*><span[^>]*>…/);
    assert.doesNotMatch(loadingHtml, /\$0\.50<|Since the last compaction/);
    await readDone();
    assert.deepEqual(asked, ["/api/sessions/s1/usage"]);
    const html = view.container.innerHTML;
    assert.equal(view.container.querySelector('[data-usage-spinner="true"]'), null, "the spinner stops when the read is done");
    assert.equal(view.container.querySelector("[data-usage-pending]"), null, "placeholders turn into values");
    assert.match(html, /Whole session/);
    assert.match(html, row("Input", "9,000"));
    assert.match(html, row("Total", "150"));
    assert.match(html, row("Cost", "$12.50"));
    assert.match(html, row("subagents and advisors", "$8.00"));
    assert.match(html, row("inherited from before a fork", "$1.00"));
    assert.doesNotMatch(html, /Since the last compaction|\$0\.50</);

    // The loaded stats changed: the whole session is read again.
    view.rerender(panel({ ...loaded, assistantMessages: 6 }));
    await readDone();
    assert.equal(asked.length, 2);
  } finally {
    view.unmount();
  }
});

test("from a host that cannot sum the session the panel keeps the loaded numbers, labelled since the last compaction", async () => {
  const { view } = mount({ error: "not supported" }, 501);
  try {
    await readDone();
    const html = view.container.innerHTML;
    assert.match(html, /Since the last compaction/);
    assert.match(html, row("Input", "1,000"));
    assert.match(html, row("Total", "14"));
    assert.match(html, row("Cost", "$0.50"));
    assert.doesNotMatch(html, /Whole session|subagents and advisors/);
  } finally {
    view.unmount();
  }
});

test("a session without a file asks for nothing, and a read that stopped at its budget says so", async () => {
  const { asked, view } = mount({ ...whole, complete: false });
  try {
    view.rerender(panel({ ...loaded, sessionFile: undefined }));
    assert.match(view.container.innerHTML, /Since the last compaction/);
    await readDone();
    assert.deepEqual(asked, []);

    view.rerender(panel());
    await readDone();
    assert.deepEqual(asked, ["/api/sessions/s1/usage"]);
    assert.match(view.container.innerHTML, /More is still being read/);
  } finally {
    view.unmount();
  }
});

test("a failed read says so with a Retry button instead of dots forever", async () => {
  const originalFetch = globalThis.fetch;
  let fail = true;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    if (fail) throw new Error("offline");
    return Response.json(whole);
  };
  const view = render(panel());
  try {
    await readDone();
    assert.match(view.container.innerHTML, /Could not read the whole session/);
    assert.equal(view.container.querySelector('[data-usage-spinner="true"]'), null);
    assert.equal(view.container.querySelector("[data-usage-pending]"), null);
    assert.match(view.container.innerHTML, row("Cost", "$0.50"), "the loaded numbers stand in while retrying");
    fail = false;
    const retry = view.getByRole("button", { name: "Retry" });
    await act(async () => { fireEvent.click(retry); });
    await readDone();
    assert.deepEqual(asked, ["/api/sessions/s1/usage", "/api/sessions/s1/usage"]);
    assert.match(view.container.innerHTML, row("Cost", "$12.50"));
    assert.equal(view.queryByRole("button", { name: "Retry" }), null);
  } finally {
    view.unmount();
    globalThis.fetch = originalFetch;
  }
});

test("a failed refresh keeps the whole-session totals and offers Retry", async () => {
  const originalFetch = globalThis.fetch;
  let fail = false;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (fail) throw new Error("offline");
    return Response.json(whole);
  };
  const view = render(panel());
  try {
    await readDone();
    assert.match(view.container.innerHTML, row("Cost", "$12.50"));
    fail = true;
    view.rerender(panel({ ...loaded, assistantMessages: 6 }));
    await readDone();
    assert.match(view.container.innerHTML, /Could not read the whole session/);
    assert.match(view.container.innerHTML, row("Cost", "$12.50"), "the good totals survive the failed refresh");
    assert.doesNotMatch(view.container.innerHTML, /\$0\.50</);
    fail = false;
    await act(async () => { fireEvent.click(view.getByRole("button", { name: "Retry" })); });
    await readDone();
    assert.equal(calls, 3);
    assert.match(view.container.innerHTML, row("Cost", "$12.50"));
    assert.equal(view.queryByRole("button", { name: "Retry" }), null);
  } finally {
    view.unmount();
    globalThis.fetch = originalFetch;
  }
});

test("reopening the panel shows the totals read last while they are read again, and keeps them if the host cannot", async () => {
  const first = mount(whole);
  await readDone();
  first.view.unmount();

  // A later read that stopped short of the whole session does not take the totals back down.
  const again = mount({ ...whole, total: sums(10, 20, 0.1), complete: false });
  assert.match(again.view.container.innerHTML, /Whole session · updating/);
  assert.match(again.view.container.innerHTML, row("Cost", "$12.50"));
  await readDone();
  assert.match(again.view.container.innerHTML, row("Cost", "$12.50"));
  again.view.unmount();

  const down = mount({ error: "not supported" }, 501);
  await readDone();
  assert.match(down.view.container.innerHTML, /Whole session · as last read/);
  assert.match(down.view.container.innerHTML, row("Cost", "$12.50"));
  down.view.unmount();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});
