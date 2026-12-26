import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test, { afterEach } from "node:test";
import React from "react";
const { cleanup, fireEvent, render } = await import("@testing-library/react/pure.js");

const { TurnView } = await import("./ChatWindow-turn.tsx");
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
  const { container, rerender } = render(view(props(live, { live: true, streaming })));
  assert.equal(header(container), null);
  assert.equal(container.querySelector(".message-assistant-footer"), null);
  assert.deepEqual(replies(container), ["go", "first comment", "second comment"]);
  const written = [...container.querySelectorAll("[data-message-text]")].at(-1);

  // Saved with its tool call: a new object, an entry id, and an activity row after it.
  const saved = [...messages, assistant([text("second comment"), call("b")], { timestamp: 1_040_000, usage: usage(1, 1) })];
  rerender(view(props(saved, { live: true })));
  assert.equal([...container.querySelectorAll("[data-message-text]")].at(-1), written, "the reply is not remounted");
  assert.deepEqual(activityRows(container).length, 2);

  // The run ends: the earlier parts fold, the reply that was last stays the same element.
  rerender(view(props(saved)));
  assert.equal([...container.querySelectorAll("[data-message-text]")].at(-1), written);
  assert.deepEqual(replies(container), ["go", "second comment"]);
});

test("with hideToolActivity off a running turn shows every message flat", () => {
  const messages = turnWithComments().slice(0, 3);
  const { container } = render(view(props(messages, { live: true, ctx: context({ hideToolActivity: false }) })));
  assert.deepEqual(activityRows(container), []);
  assert.match(container.textContent, /first comment/);
  assert.match(container.textContent, /run a/);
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

test("an open activity row survives the turn growing", () => {
  const messages = turnWithComments().slice(0, 3);
  const open = "t/anchor";
  const { container, rerender } = render(view(props(messages, { live: true })));
  const toggles = [];
  rerender(view(props(messages, { live: true, ctx: context({ onToggleActivity: (key) => toggles.push(key) }) })));
  fireEvent.click(container.querySelector("[data-activity-row]"));
  assert.equal(toggles.length, 1);
  assert.notEqual(toggles[0], open);
  const grown = turnWithComments().slice(0, 5);
  rerender(view(props(grown, { live: true, openActivity: toggles[0] })));
  assert.equal(container.querySelector("[data-activity-row]").getAttribute("aria-expanded"), "true");
});
