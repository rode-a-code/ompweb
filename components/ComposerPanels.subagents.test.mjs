import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import React from "react";
import { mock } from "bun:test";

// What the cards send (Message, Stop) is answered from here; the rest of the client is the real module.
const real = await import("../lib/agent-client.ts");
const { TransportLostError } = real;
const sent = [];
let answer = async () => ({});
mock.module("@/lib/agent-client", () => ({
  ...real,
  sendAgentCommand: async (sessionId, command) => {
    sent.push({ sessionId, command });
    return answer(command);
  },
}));
const { act, cleanup, fireEvent, render, screen, waitFor, within } = await import("@testing-library/react/pure.js");

const { WorkPanelBody, WorkPopover } = await import("./WorkPanel.tsx");
const { workSummary } = await import("../lib/work-summary.ts");
const { translate } = await import("../lib/i18n/index.tsx");

beforeEach(() => {
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  // Collapsible headers scroll their active row into view.
  window.HTMLElement.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  delete window.matchMedia;
  delete window.HTMLElement.prototype.scrollIntoView;
  sent.length = 0;
  answer = async () => ({});
});

const child = (id, fields = {}) => ({ id, agent: "explore", index: 0, status: "started", source: "live", ...fields });
const finishedRoster = (count, failed = 0) => Array.from({ length: count }, (_, index) => child(`Done${index}`, { index, status: index < failed ? "failed" : "completed" }));
/** A running entry; `progress` is what omp last said about it (omitted fields fall back to the defaults above). */
const running = ({ progress = {}, ...subagent } = {}) => child("scout-1", {
  task: "Complete assignment thoroughly:\n\nfind the failing test",
  assignment: "find the failing test",
  ...subagent,
  progress: { resolvedModel: "anthropic/claude-sonnet-4-5", durationMs: 125_000, tokens: 38_000, cost: 0.12, ...progress },
});
const events = (...labels) => ({ "scout-1": labels.map((label, seq) => ({ label, seq, timestamp: seq })) });
const bodyProps = (phases = [], subagents = [], runActive = false, extra = {}) => ({
  phases, summary: workSummary(phases, subagents, runActive), events: {}, onSelectSubagent() {}, sessionId: "session-1", canCommand: true, ...extra,
});
const renderBody = (props) => render(React.createElement(WorkPanelBody, props));
const plan = (statuses) => [{ name: "Build", tasks: statuses.map((status, index) => ({ content: `task ${index + 1}`, status })) }];

// ---- finished, and entries that only look started ----------------------------------

test("once nothing runs the finished subagents fold away under their count (#352)", () => {
  const view = renderBody(bodyProps([], finishedRoster(6)));
  assert.equal(view.container.querySelector(".work-head").textContent, "6 subagents finished");
  const fold = screen.getByRole("button", { name: "6 subagents finished" });
  assert.equal(fold.getAttribute("aria-expanded"), "false", "closed at first");
  assert.equal(view.container.querySelectorAll(".work-finished-row").length, 0);
  assert.equal(view.container.querySelector(".work-card"), null, "no card for what is not running");
  fireEvent.click(fold);
  assert.equal(fold.getAttribute("aria-expanded"), "true");
  assert.deepEqual([...view.container.querySelectorAll(".work-finished-id")].map((node) => node.textContent), finishedRoster(6).map((subagent) => subagent.id));
});

test("failed subagents come first in the fold, marked, and are not counted as finished work", () => {
  const view = renderBody(bodyProps([], finishedRoster(6, 2)));
  fireEvent.click(screen.getByRole("button", { name: "6 subagents finished" }));
  const rows = [...view.container.querySelectorAll(".work-finished li")];
  assert.deepEqual(rows.slice(0, 2).map((row) => row.classList.contains("is-failed")), [true, true]);
  assert.deepEqual(rows.slice(2).map((row) => row.classList.contains("is-failed")), [false, false, false, false]);
  assert.equal(view.container.querySelector(".work-head").textContent, "6 subagents finished", "the head counts the failed ones too: they ended");
  assert.equal(bodyProps([], finishedRoster(6, 2)).summary.failed.length, 2);
});

test("entries left started but not running (aborted, history) are finished, each with its own icon, and nothing works", () => {
  const roster = [child("aborted", { status: "aborted" }), child("old", { status: "started", source: "history" })];
  const view = renderBody(bodyProps([], roster));
  assert.equal(view.container.querySelector(".work-card"), null);
  assert.equal(view.container.querySelector(".work-count"), null, "no 'N working'");
  fireEvent.click(screen.getByRole("button", { name: "2 subagents finished" }));
  const rows = [...view.container.querySelectorAll(".work-finished-row")];
  const iconOf = (row) => [...row.querySelector("svg").classList].find((name) => name.startsWith("lucide-") && name !== "lucide");
  assert.deepEqual(rows.map(iconOf), ["lucide-ban", "lucide-circle"], "each keeps its own status icon");
  assert.equal(rows[1].closest("li").classList.contains("is-failed"), false);
});

// ---- the running cards ----------------------------------------------------------------

test("a running subagent gets a low card: its name, time · model · tokens · cost, what it is on and its last tool calls, the running one last", () => {
  const opened = [];
  // omp lists the finished calls newest first.
  const recentTools = [{ tool: "grep", args: "todo" }, { tool: "read", args: "b.ts" }, { tool: "read", args: "a.ts" }];
  const view = renderBody(bodyProps([], [running({ progress: { currentTool: "bash", currentToolArgs: "npm\n  test", lastIntent: "run the tests", recentTools } })], true, {
    events: events("→ bash (command)"),
    onSelectSubagent: (subagent) => opened.push(subagent),
  }));
  const card = view.container.querySelector(".work-card");
  assert.equal(card.querySelector(".work-card-id").textContent, "scout-1");
  assert.equal(card.querySelector(".work-card-meta").textContent, "2:05 · claude-sonnet-4-5 · 38k · $0.12");
  assert.equal(card.querySelector(".work-card-does").textContent, "run the tests");
  assert.equal(card.querySelector(".work-card-log").textContent, "read b.ts\ngrep todo\nbash npm test", "the last three calls, one line each");
  assert.equal(card.querySelector(".work-spinner").classList.contains("is-still"), false);
  fireEvent.click(within(card).getByRole("button", { name: "Open scout-1" }));
  assert.deepEqual(opened.map((subagent) => subagent.id), ["scout-1"]);
});

test("what it is on: a retry first, else what it was asked; the text it wrote stands in for the log until it calls a tool", () => {
  const { unmount } = renderBody(bodyProps([], [running({ progress: { currentTool: "edit", lastIntent: "fix the typo", retryState: { attempt: 2, maxAttempts: 3 } } })], true));
  assert.equal(document.querySelector(".work-card-does").textContent, "retrying 2/3");
  unmount();
  const asked = renderBody(bodyProps([], [running()], true, { events: events("I'll read the tests first.") }));
  assert.equal(asked.container.querySelector(".work-card-does").textContent, "find the failing test");
  assert.equal(asked.container.querySelector(".work-card-log").textContent, "I'll read the tests first.");
});

test("the elapsed time ticks once a second from omp's last word, and stays put for a saved entry or without one", async () => {
  const lastUpdate = Date.now() - 5_000;
  const live = renderBody(bodyProps([], [running({ lastUpdate, progress: { durationMs: 60_000 } })], true));
  assert.equal(live.container.querySelector(".work-card-meta").textContent, "1:05 · claude-sonnet-4-5 · 38k · $0.12");
  await waitFor(() => assert.equal(live.container.querySelector(".work-card-meta").textContent, "1:06 · claude-sonnet-4-5 · 38k · $0.12"), { timeout: 1_500 });
  live.unmount();
  const still = renderBody(bodyProps([], [running({ progress: { durationMs: 60_000 } })], true));
  assert.equal(still.container.querySelector(".work-card-meta").textContent, "1:00 · claude-sonnet-4-5 · 38k · $0.12");
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.equal(still.container.querySelector(".work-card-meta").textContent, "1:00 · claude-sonnet-4-5 · 38k · $0.12", "a saved copy keeps no time of omp's last word");
});

test("a saved copy's entry is shown, still: no Message or Stop", () => {
  const view = renderBody(bodyProps([], [running({ saved: true })], true, { still: true, canCommand: false }));
  const card = view.container.querySelector(".work-card");
  assert.equal(card.querySelector(".work-spinner").classList.contains("is-still"), true);
  assert.deepEqual(within(card).getAllByRole("button").map((button) => button.getAttribute("aria-label")), ["Open scout-1"]);
});

test("Message and Stop need the server's transcript on screen and a session to send to", () => {
  const names = (props) => within(renderBody(props).container.querySelector(".work-card")).getAllByRole("button").map((button) => button.getAttribute("aria-label"));
  assert.deepEqual(names(bodyProps([], [running()], true)), ["Open scout-1", "Message scout-1", "Stop scout-1"]);
  assert.deepEqual(names(bodyProps([], [running()], true, { canCommand: false })), ["Open scout-1"], "a saved copy of the transcript, or a run another browser started");
  assert.deepEqual(names(bodyProps([], [running()], true, { sessionId: undefined })), ["Open scout-1"], "a new chat without a session yet");
});

// ---- Message ----------------------------------------------------------------------------

test("a message goes to the subagent as steer_subagent, says Sent and closes the box; Enter during an IME composition does not send", async () => {
  const view = renderBody(bodyProps([], [running()], true));
  const card = view.container.querySelector(".work-card");
  const toggle = within(card).getByRole("button", { name: "Message scout-1" });
  assert.equal(view.container.querySelector(".work-message"), null, "closed at first");
  fireEvent.click(toggle);
  const box = within(card).getByRole("textbox", { name: "Message scout-1" });
  assert.equal(document.activeElement, box, "the box takes the focus");
  assert.equal(within(card).getByRole("button", { name: "Send" }).disabled, true, "nothing to send yet");

  fireEvent.change(box, { target: { value: "also check the docs" } });
  fireEvent.keyDown(box, { key: "Enter", code: "Enter", isComposing: true });
  assert.deepEqual(sent, [], "the Enter that confirms a composition is not a send");
  fireEvent.keyDown(box, { key: "Enter", code: "Enter" });
  await waitFor(() => assert.deepEqual(sent, [{ sessionId: "session-1", command: { type: "steer_subagent", subagentId: "scout-1", message: "also check the docs" } }]));
  assert.equal(within(card).getByRole("status").textContent, "Sent");
  assert.equal(card.querySelector(".work-message-input"), null);
  assert.equal(within(card).queryByRole("alert"), null);
});

test("a message that definitely failed keeps its text and shows why under the box", async () => {
  answer = async () => { throw new Error("boom"); };
  const view = renderBody(bodyProps([], [running()], true));
  const card = view.container.querySelector(".work-card");
  fireEvent.click(within(card).getByRole("button", { name: "Message scout-1" }));
  fireEvent.change(within(card).getByRole("textbox"), { target: { value: "keep me" } });
  fireEvent.click(within(card).getByRole("button", { name: "Send" }));
  await waitFor(() => assert.equal(within(card).getByRole("alert").textContent, "boom"));
  assert.equal(within(card).getByRole("textbox").value, "keep me");
  assert.equal(within(card).queryByRole("status"), null);
});

test("a subagent that ended while the message was on its way gets the friendly text, and the box empties", async () => {
  answer = async () => { throw Object.assign(new Error("steer_subagent: subagent not running: scout-1"), { code: "rpc_command_failed" }); };
  const view = renderBody(bodyProps([], [running()], true));
  const card = view.container.querySelector(".work-card");
  fireEvent.click(within(card).getByRole("button", { name: "Message scout-1" }));
  fireEvent.change(within(card).getByRole("textbox"), { target: { value: "gone" } });
  fireEvent.click(within(card).getByRole("button", { name: "Send" }));
  await waitFor(() => assert.equal(within(card).getByRole("alert").textContent, translate("errors.subagent_not_running")));
  assert.equal(within(card).getByRole("textbox").value, "");
});

test("a link that dropped after the message went out does not offer it again", async () => {
  answer = async () => { throw new TransportLostError("the link dropped"); };
  const view = renderBody(bodyProps([], [running()], true));
  const card = view.container.querySelector(".work-card");
  fireEvent.click(within(card).getByRole("button", { name: "Message scout-1" }));
  fireEvent.change(within(card).getByRole("textbox"), { target: { value: "maybe sent" } });
  fireEvent.click(within(card).getByRole("button", { name: "Send" }));
  await waitFor(() => assert.equal(within(card).getByRole("alert").textContent, translate("agentSession.transportLostMaybeSent")));
  assert.equal(within(card).getByRole("textbox").value, "");
});

// ---- Stop -------------------------------------------------------------------------------

test("Stop needs two taps: the first arms a red Stop? for three seconds, the second posts cancel_subagent", async () => {
  const view = renderBody(bodyProps([], [running()], true));
  const card = view.container.querySelector(".work-card");
  const stop = () => within(card).getByRole("button", { name: /Stop/ });
  fireEvent.click(stop());
  assert.deepEqual(sent, [], "one tap sends nothing");
  assert.equal(stop().textContent, "Stop?");
  assert.equal(stop().classList.contains("is-armed"), true);
  fireEvent.click(stop());
  await waitFor(() => assert.deepEqual(sent, [{ sessionId: "session-1", command: { type: "cancel_subagent", subagentId: "scout-1" } }]));
  assert.equal(stop().getAttribute("aria-label"), "Stop scout-1", "back to plain Stop");
  assert.equal(within(card).queryByRole("alert"), null);
});

test("an armed Stop? stands down by itself, and `cancelled: false` (it had ended) is quiet", async () => {
  answer = async () => ({ cancelled: false });
  const view = renderBody(bodyProps([], [running()], true));
  const card = view.container.querySelector(".work-card");
  const stop = () => within(card).getByRole("button", { name: /Stop/ });
  fireEvent.click(stop());
  await waitFor(() => assert.equal(stop().getAttribute("aria-label"), "Stop scout-1"), { timeout: 3_500 });
  assert.deepEqual(sent, []);
  fireEvent.click(stop());
  fireEvent.click(stop());
  await waitFor(() => assert.equal(sent.length, 1));
  await waitFor(() => assert.equal(stop().disabled, false));
  assert.equal(within(card).queryByRole("alert"), null, "nothing to say");
});

test("Escape disarms Stop? or closes the message box, and does not reach the shortcut that would abort the main run", () => {
  const view = renderBody(bodyProps([], [running()], true));
  const card = view.container.querySelector(".work-card");
  fireEvent.click(within(card).getByRole("button", { name: "Stop scout-1" }));
  const escape = (target) => {
    const event = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  assert.equal(escape(card), true, "stopped at the card");
  assert.equal(within(card).getByRole("button", { name: "Stop scout-1" }).textContent, "", "disarmed");
  fireEvent.click(within(card).getByRole("button", { name: "Message scout-1" }));
  assert.ok(view.container.querySelector(".work-message"));
  assert.equal(escape(card), true);
  assert.equal(view.container.querySelector(".work-message"), null, "closed, and only that");
});

// ---- tasks ------------------------------------------------------------------------------

test("the settled tasks fold into 'N tasks done', the rest stay in order under a header that names the task", () => {
  const phases = plan(["completed", "completed", "completed", "abandoned", "in_progress", "pending", "pending"]);
  const view = renderBody(bodyProps(phases, [], true));
  assert.equal(view.container.querySelector(".work-head-left").textContent, "Task 5 of 7: task 5");
  assert.deepEqual([...view.container.querySelectorAll(".work-task")].map((row) => row.textContent), ["task 5", "task 6", "task 7"], "closed at first");
  assert.equal(view.container.querySelectorAll(".work-seg > i").length, 7, "one segment per task");
  fireEvent.click(screen.getByRole("button", { name: "4 tasks done" }));
  const done = [...view.container.querySelectorAll(".work-task")].filter((row) => row.querySelector(".work-task-done"));
  assert.deepEqual(done.map((row) => row.textContent), ["task 1", "task 2", "task 3", "task 4"]);
});

test("all done, the header says so with a check; over 24 tasks the bar is one continuous one", () => {
  const done = renderBody(bodyProps(plan(Array(9).fill("completed")), [], false));
  assert.equal(done.container.querySelector(".work-head-left").textContent, "9 of 9 tasks done");
  assert.equal(done.container.querySelector(".work-count"), null);
  done.unmount();
  const statuses = [...Array(30).fill("completed"), "in_progress", ...Array(9).fill("pending")];
  const view = renderBody(bodyProps(plan(statuses), [], true));
  assert.equal(view.container.querySelector(".work-seg").classList.contains("is-single"), true);
  assert.equal(view.container.querySelector(".work-seg-fill").style.width, "75%");
});

// ---- the in-chat popover ----------------------------------------------------------------

test("the popover is non-modal: the close button and Escape close it, and onPanelChange reports its close function", () => {
  const closed = [];
  const reported = [];
  const view = render(React.createElement(WorkPopover, { ...bodyProps([], [running()], true), onClose: () => closed.push(1), onPanelChange: (close) => reported.push(close) }));
  const panel = screen.getByRole("region", { name: "Tasks and subagents" });
  assert.equal(panel.id, "work-popover");
  assert.equal(panel.getAttribute("aria-modal"), null);
  assert.ok(panel.querySelector(".work-card"), "the body is inside");
  assert.ok(panel.querySelector(".work-head.is-popover"));
  assert.ok(panel.querySelector(".work-popover-close"));
  assert.equal(panel.parentElement, view.container, "mounted in place, not as a body portal or modal");
  assert.equal(document.querySelector('[role="dialog"]'), null, "no dialog or veil over the page");
  assert.notEqual(document.activeElement, panel, "non-modal: opening leaves focus where it was");
  assert.equal(reported.length, 1);
  assert.equal(typeof reported[0], "function");

  fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
  fireEvent.keyDown(panel, { key: "Escape" });
  assert.deepEqual(closed, [1, 1]);

  view.unmount();
  assert.deepEqual(reported, [reported[0], null], "null once it is gone");
});

test("opening a message box scrolls its field into view inside the popover", () => {
  const scrolled = [];
  const original = window.HTMLElement.prototype.scrollIntoView;
  window.HTMLElement.prototype.scrollIntoView = function (...args) { scrolled.push({ element: this, args }); };
  const view = render(React.createElement(WorkPopover, { ...bodyProps([], [running()], true), onClose() {} }));
  try {
    const card = view.container.querySelector(".work-card");
    fireEvent.click(within(card).getByRole("button", { name: "Message scout-1" }));
    const box = within(card).getByRole("textbox", { name: "Message scout-1" });
    assert.ok(scrolled.some(({ element, args }) => element === box && args[0]?.block === "nearest"), "the message field is scrolled into view");
    assert.ok(within(card).getByRole("button", { name: "Send" }), "Send stays reachable with the field");
  } finally {
    window.HTMLElement.prototype.scrollIntoView = original;
  }
});

test("Escape closes a card's message box first and then the popover, and neither reaches a window listener", () => {
  const closed = [];
  const reached = [];
  const listener = (event) => reached.push(event.key);
  window.addEventListener("keydown", listener);
  const view = render(React.createElement(WorkPopover, { ...bodyProps([], [running()], true), onClose: () => closed.push(1) }));
  try {
    const card = view.container.querySelector(".work-card");
    fireEvent.click(within(card).getByRole("button", { name: "Message scout-1" }));
    const box = within(card).getByRole("textbox", { name: "Message scout-1" });
    fireEvent.keyDown(box, { key: "Escape" });
    assert.equal(view.container.querySelector(".work-message"), null, "the message box took the first Escape");
    assert.deepEqual(closed, [], "the popover stays open");
    assert.equal(document.activeElement, within(card).getByRole("button", { name: "Message scout-1" }), "focus stays inside the card");
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    assert.deepEqual(closed, [1], "the second Escape closes the popover");
    assert.deepEqual(reached, [], "the window listener (Esc = stop agent) never saw either Escape");
  } finally {
    view.unmount();
    window.removeEventListener("keydown", listener);
  }
});
