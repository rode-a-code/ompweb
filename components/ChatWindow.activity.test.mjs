import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test, { afterEach } from "node:test";
import React from "react";
const { act, cleanup, fireEvent, render, renderHook } = await import("@testing-library/react/pure.js");

const { TurnView } = await import("./ChatWindow-turn.tsx");
const { useFoldOverrides } = await import("./ChatWindow.tsx");
const { splitTurns, collectToolResults } = await import("../lib/chat-transcript-plan.ts");
afterEach(cleanup);

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const usage = (input, output) => ({ input, output, cacheRead: 0, cacheWrite: 0, cost: zeroCost });
const call = (id) => ({ type: "toolCall", toolCallId: id, toolName: "bash", input: { command: `run ${id}` } });
const text = (value) => ({ type: "text", text: value });
const assistant = (content, extra = {}) => ({ role: "assistant", provider: "p", model: "one", content, ...extra });
const toolResult = (id, timestamp) => ({ role: "toolResult", toolCallId: id, content: [text("ok")], timestamp });

/** A turn with two comments, then the final reply; every message timestamped and reported. */
function turnWithComments() {
  const at = (seconds, content, extra) => assistant(content, { timestamp: 1_000_000 + seconds * 1000, usage: usage(5_000, 1_000), ...extra });
  return [
    { role: "user", content: "go", timestamp: 1_000_000 },
    at(5, [text("first comment"), call("a")]),
    toolResult("a", 1_030_000),
    at(40, [text("second comment"), call("b"), call("c")]),
    toolResult("b", 1_045_000),
    toolResult("c", 1_050_000),
    at(72, [text("final reply")]),
  ];
}

function context(overrides) {
  return {
    modelNames: { "p:one": "Model One", "p:two": "Model Two" }, cwd: undefined, sessionId: "s", toolCallsDefaultCollapsed: true, expandThinkingByDefault: false,
    hideThinking: false, showToolCalls: false, hideToolActivity: true, neverFold: false, isNew: false, sessionBusy: false, isCompacting: false,
    forkingEntryId: null, editingEntryId: null, handleFork() {}, handleEdit: async () => true, refByMessage: new Map(), forkByMessage: new Map(),
    messageRefs: { current: [] }, onToggleTurn() {}, onToggleActivity() {}, ...overrides,
  };
}

function props(messages, overrides = {}) {
  const [turn] = splitTurns(messages);
  return {
    ctx: context(), messages, entryIds: messages.map((_, i) => `e${i}`), toolResults: collectToolResults(messages), turn, start: turn.start, end: turn.end,
    turnKey: "t", live: false, open: false, opened: false, openActivity: "", streaming: null, tokensPerSecond: undefined, ...overrides,
  };
}

const view = (p) => React.createElement(TurnView, p);
const replies = (container) => [...container.querySelectorAll("[data-message-text]")].map((node) => node.textContent);
const activityRows = (container) => [...container.querySelectorAll("[data-activity-row]")].map((node) => node.textContent);
const header = (container) => container.querySelector("[data-turn-header]");

test("a finished turn closes to its header and final reply; open, the comments stand between activity rows", () => {
  const messages = turnWithComments();
  const toggled = [];
  const closed = render(view(props(messages, { ctx: context({ onToggleTurn: (key, open) => toggled.push([key, open]) }) })));
  assert.deepEqual(replies(closed.container), ["go", "final reply"]);
  assert.deepEqual(activityRows(closed.container), []);
  // Steps, comments, duration and the turn's tokens, once.
  assert.equal(header(closed.container).textContent, "3 steps · 2 comments · 1m 12s · 15k in · 3k out");
  assert.equal(header(closed.container).getAttribute("aria-expanded"), "false");
  fireEvent.click(header(closed.container));
  assert.deepEqual(toggled, [["t", true]]);

  closed.rerender(view(props(messages, { open: true, opened: true })));
  assert.deepEqual(replies(closed.container), ["go", "first comment", "second comment", "final reply"]);
  // Activity rows carry steps and time only.
  assert.deepEqual(activityRows(closed.container), ["1 step · 25s", "2 steps · 10s"]);
});

test("a turn of one run of steps and no comment shows the steps once its header is opened by hand", () => {
  const messages = [{ role: "user", content: "go" }, assistant([call("a")]), toolResult("a"), assistant([text("done")])];
  // Open by default (the setting, or a run that ended while the reader was away): the row stays a row.
  const { container, rerender } = render(view(props(messages, { open: true })));
  assert.equal(activityRows(container).length, 1);
  rerender(view(props(messages, { open: true, opened: true })));
  assert.equal(activityRows(container).length, 0);
  assert.match(container.textContent, /run a/);
  // No timestamps, no usage: the header shows nothing it does not know.
  assert.equal(header(container).textContent, "1 step");
});

test("a turn that is only text has no header", () => {
  const { container } = render(view(props([{ role: "user", content: "go" }, assistant([text("hi")])])));
  assert.equal(header(container), null);
});

test("a running turn has no header and no action bar on its replies; saving its streaming reply keeps the same element", () => {
  const messages = turnWithComments().slice(0, 3);
  const streaming = assistant([text("second comment")], { timestamp: 1_040_000 });
  const live = [...messages, streaming];
  const { container, rerender } = render(view(props(live, { live: true, open: true, streaming })));
  assert.equal(header(container), null);
  assert.equal(container.querySelector(".message-assistant-footer"), null);
  assert.deepEqual(replies(container), ["go", "first comment", "second comment"]);
  const written = [...container.querySelectorAll("[data-message-text]")].at(-1);

  // Saved with its tool call: a new object, an entry id, and an activity row after it.
  const saved = [...messages, assistant([text("second comment"), call("b")], { timestamp: 1_040_000, usage: usage(1, 1) })];
  rerender(view(props(saved, { live: true, open: true })));
  assert.equal([...container.querySelectorAll("[data-message-text]")].at(-1), written, "the reply is not remounted");
  assert.deepEqual(activityRows(container).length, 2);

  // The run ends: the earlier parts fold, the reply that was last stays the same element.
  rerender(view(props(saved)));
  assert.equal([...container.querySelectorAll("[data-message-text]")].at(-1), written);
  assert.deepEqual(replies(container), ["go", "second comment"]);
});

test("with hideToolActivity off a running turn shows every message flat", () => {
  const messages = turnWithComments().slice(0, 3);
  const { container } = render(view(props(messages, { live: true, open: true, ctx: context({ hideToolActivity: false }) })));
  assert.deepEqual(activityRows(container), []);
  assert.match(container.textContent, /first comment/);
  assert.match(container.textContent, /run a/);
});

/** A running turn ending in a step: a comment, a shown `!command`, a failed call, then the step being run. */
function runningTurn() {
  return [
    { role: "user", content: "go", timestamp: 1_000_000 },
    assistant([text("first comment"), call("a")], { timestamp: 1_005_000 }),
    toolResult("a", 1_030_000),
    { role: "bashExecution", command: "ls -a", output: "listed", excludeFromContext: false, timestamp: 1_035_000 },
    assistant([call("x")], { timestamp: 1_050_000, errorMessage: "Provider is down", stopReason: "error" }),
    toolResult("x", 1_055_000),
    assistant([text("second comment"), call("b")], { timestamp: 1_060_000 }),
  ];
}

test("a closed running turn shows its anchor, the newest agent text, errors and !command output; no activity rows, no header", () => {
  const messages = runningTurn();
  const { container, rerender } = render(view(props(messages, { live: true, open: false })));
  assert.equal(header(container), null);
  assert.deepEqual(activityRows(container), []);
  assert.deepEqual(replies(container), ["go", "second comment"], "only the newest agent text");
  assert.match(container.querySelector("[role=alert]").textContent, /Provider is down/, "an error stays visible");
  assert.match(container.textContent, /ls -a/);
  assert.doesNotMatch(container.textContent, /run a|run x|run b/, "no step is shown");

  // The newest text changes as the agent goes on: the one before it goes, nothing else moves.
  rerender(view(props(messages.slice(0, 3), { live: true, open: false })));
  assert.deepEqual(replies(container), ["go", "first comment"]);

  // Text being written now is the newest text, and stays the same element as it grows.
  const writing = assistant([text("third com")], { timestamp: 1_070_000 });
  rerender(view(props([...messages, writing], { live: true, open: false, streaming: writing })));
  assert.deepEqual(replies(container), ["go", "third com"]);
  const written = [...container.querySelectorAll("[data-message-text]")].at(-1);
  const longer = assistant([text("third comment")], { timestamp: 1_070_000 });
  rerender(view(props([...messages, longer], { live: true, open: false, streaming: longer })));
  assert.equal([...container.querySelectorAll("[data-message-text]")].at(-1), written);
});

test("opening and closing a running turn keeps its anchor and its newest text mounted", () => {
  const messages = runningTurn().slice(0, 3);
  const { container, rerender } = render(view(props(messages, { live: true, open: true })));
  const anchor = container.querySelector("[data-message-text]");
  const comment = [...container.querySelectorAll("[data-message-text]")].at(-1);
  assert.deepEqual(activityRows(container), ["1 step · 25s"]);
  rerender(view(props(messages, { live: true, open: false })));
  assert.deepEqual(activityRows(container), []);
  assert.deepEqual([...container.querySelectorAll("[data-message-text]")], [anchor, comment]);
  rerender(view(props(messages, { live: true, open: true })));
  assert.deepEqual(activityRows(container), ["1 step · 25s"]);
  assert.deepEqual([...container.querySelectorAll("[data-message-text]")], [anchor, comment]);
});

test("a closed running turn stays closed with hideToolActivity off; never fold shows it flat whatever the preference", () => {
  const messages = runningTurn().slice(0, 3);
  const closed = render(view(props(messages, { live: true, open: false, ctx: context({ hideToolActivity: false }) })));
  assert.deepEqual(activityRows(closed.container), []);
  assert.doesNotMatch(closed.container.textContent, /run a/);
  closed.rerender(view(props(messages, { live: true, open: true, ctx: context({ hideToolActivity: false }) })));
  assert.match(closed.container.textContent, /run a/);
  const flat = render(view(props(messages, { live: true, open: false, ctx: context({ neverFold: true }) })));
  assert.match(flat.container.textContent, /run a/);
  assert.deepEqual(replies(flat.container), ["go", "first comment"]);
});

test("the finished turn's header ends with its cost when its requests reported one, cents or less", () => {
  const at = (seconds, content, total) => assistant(content, { timestamp: 1_000_000 + seconds * 1000, usage: { ...usage(5_000, 1_000), cost: { ...zeroCost, total } } });
  const messages = (totals) => [
    { role: "user", content: "go", timestamp: 1_000_000 },
    at(5, [text("first comment"), call("a")], totals[0]),
    toolResult("a", 1_030_000),
    at(40, [text("second comment"), call("b"), call("c")], totals[1]),
    toolResult("b", 1_045_000),
    toolResult("c", 1_050_000),
    at(72, [text("final reply")], totals[2]),
  ];
  const { container, rerender } = render(view(props(messages([0.12, 0.3, 0.0002]))));
  assert.equal(header(container).textContent, "3 steps · 2 comments · 1m 12s · 15k in · 3k out · $0.42");
  rerender(view(props(messages([0.0002, 0.0001, 0.0001]))));
  assert.equal(header(container).textContent, "3 steps · 2 comments · 1m 12s · 15k in · 3k out · $0.0004");
  // No priced request: no cost part, never $0.00.
  rerender(view(props(messages([0, 0, 0]))));
  assert.equal(header(container).textContent, "3 steps · 2 comments · 1m 12s · 15k in · 3k out");
});

test("the model is named once per turn and where it changes, and only the final reply keeps its action bar on show", () => {
  const reply = (model, body) => assistant([text(body)], { model });
  const messages = [
    { role: "user", content: "go" },
    assistant([call("a")]),
    reply("one", "first"),
    assistant([call("b")]),
    reply("one", "second"),
    assistant([call("c")], { model: "two" }),
    reply("two", "last"),
  ];
  const { container } = render(view(props(messages, { open: true })));
  const labels = [...container.querySelectorAll(".message-model-label")].filter((node) => node.style.display !== "none").map((node) => node.textContent);
  assert.deepEqual(labels, ["Model One", "Model Two"]);
  const onDemand = [...container.querySelectorAll(".chat-message")].filter((node) => node.hasAttribute("data-actions")).map((node) => node.textContent);
  assert.equal(onDemand.some((value) => value.includes("last")), false);
  assert.equal(onDemand.some((value) => value.includes("first")), true);
});

test("the reader's folds outlast their run, but a change of preference starts every turn over", () => {
  const { result, rerender } = renderHook(({ preference }) => useFoldOverrides(preference), { initialProps: { preference: "auto" } });
  act(() => {
    result.current.toggleTurn("t1", false);
    result.current.toggleTurn("t2", true);
    result.current.toggleActivity("t2/anchor:a0");
  });
  assert.deepEqual(result.current.openTurns, { t1: false, t2: true });
  assert.deepEqual([...result.current.openRows], ["t2/anchor:a0"]);
  rerender({ preference: "minimized" });
  assert.deepEqual(result.current.openTurns, {});
  assert.equal(result.current.openRows.size, 0);
  // A click under the new preference is kept, and going back does not bring the old folds back.
  act(() => result.current.setTurns(["t3", "t4"], false));
  assert.deepEqual(result.current.openTurns, { t3: false, t4: false });
  rerender({ preference: "auto" });
  assert.deepEqual(result.current.openTurns, {});
});

test("an open activity row survives the turn growing", () => {
  const messages = turnWithComments().slice(0, 3);
  const open = "t/anchor";
  const { container, rerender } = render(view(props(messages, { live: true, open: true })));
  const toggles = [];
  rerender(view(props(messages, { live: true, open: true, ctx: context({ onToggleActivity: (key) => toggles.push(key) }) })));
  fireEvent.click(container.querySelector("[data-activity-row]"));
  assert.equal(toggles.length, 1);
  assert.notEqual(toggles[0], open);
  const grown = turnWithComments().slice(0, 5);
  rerender(view(props(grown, { live: true, open: true, openActivity: toggles[0] })));
  assert.equal(container.querySelector("[data-activity-row]").getAttribute("aria-expanded"), "true");
});
