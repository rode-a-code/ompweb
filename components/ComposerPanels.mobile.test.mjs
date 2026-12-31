import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
const { act, cleanup, render, renderHook, screen } = await import("@testing-library/react/pure.js");

const { ComposerPanels, transcriptMinHeight } = await import("./ComposerPanels.tsx");
const { WorkPanelBody, WorkPopover, useWorkRowVisible } = await import("./WorkPanel.tsx");
const { workSummary } = await import("../lib/work-summary.ts");
const { stubDesktop, stubPhone } = await import("../tests/mobile-viewport.mjs");

const cleanups = [];
afterEach(() => {
  cleanup();
  while (cleanups.length > 0) cleanups.pop()();
  document.body.replaceChildren();
  localStorage.clear();
  delete window.HTMLElement.prototype.scrollIntoView;
});

function phone(options) {
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const stub = stubPhone(options);
  cleanups.push(() => stub.restore());
  return stub;
}

function desktop(options) {
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const stub = stubDesktop(options);
  cleanups.push(() => stub.restore());
  return stub;
}

/** One phase of `total` tasks, the first `done` completed and the next in progress. */
function plan(done, total) {
  return [{
    name: "Build",
    tasks: Array.from({ length: total }, (_, index) => ({
      content: `task ${index}`,
      status: index < done ? "completed" : index === done ? "in_progress" : "pending",
    })),
  }];
}

function roster(count, status, extra = {}) {
  return Array.from({ length: count }, (_, index) => ({ id: `s${index}`, agent: "explore", index, status, task: `job ${index}`, source: "live", ...extra }));
}

function renderPanels(props = {}) {
  return render(React.createElement(ComposerPanels, { todoPhases: [], subagents: [], ...props }));
}

function keyboardField() {
  return document.body.appendChild(document.createElement("textarea"));
}

const row = (view) => view.container.querySelector("[data-work-row]");

// ---- the row on a phone ---------------------------------------------------------

test("a phone keeps the row for finished work too, with the same height as a desktop", () => {
  const viewport = phone();
  const view = renderPanels({ todoPhases: plan(13, 13), subagents: roster(9, "completed") });
  assert.ok(row(view), "every task done and nothing running still has a row");
  assert.equal(row(view).style.height, "34px");
  view.rerender(React.createElement(ComposerPanels, { todoPhases: plan(12, 13), subagents: roster(2, "started") }));
  assert.equal(row(view).style.height, "34px");
  viewport.restore();
  desktop();
  view.rerender(React.createElement(ComposerPanels, { todoPhases: plan(12, 13), subagents: roster(2, "started") }));
  assert.equal(row(view).style.height, "34px");
});

test("a plan without tasks has no row", () => {
  phone();
  const view = renderPanels({ todoPhases: [{ name: "Empty", tasks: [] }] });
  assert.equal(view.container.innerHTML, "");
});

test("a phone with one live status hosts it in the row", () => {
  phone();
  renderPanels({ todoPhases: plan(13, 13), subagents: roster(1, "started"), liveStatus: "Thinking" });
  const status = screen.getByRole("status");
  assert.equal(status.textContent, "Thinking");
  assert.ok(row({ container: document.body }).contains(status));
});

// ---- the soft keyboard ---------------------------------------------------------

test("the open phone keyboard hides the row, with the status it hosted, and closing it brings it back", () => {
  const viewport = phone();
  const view = renderPanels({ todoPhases: plan(3, 13), subagents: roster(2, "started"), liveStatus: "Thinking" });
  assert.ok(row(view));
  assert.equal(screen.getByRole("status").textContent, "Thinking");

  const field = keyboardField();
  act(() => field.focus());
  viewport.resize(400);
  assert.equal(row(view), null);
  assert.equal(screen.queryByRole("status"), null, "no host row: the composer's bar takes over");

  act(() => field.blur());
  assert.ok(row(view));
  assert.equal(screen.getByRole("status").textContent, "Thinking");
});

test("a focused field without a shrunken viewport (hardware keyboard) keeps the row", () => {
  phone();
  const view = renderPanels({ todoPhases: plan(3, 13), subagents: roster(2, "started") });
  act(() => keyboardField().focus());
  assert.ok(row(view));
});

test("the keyboard strips the row only at phone width", () => {
  const viewport = desktop();
  const view = renderPanels({ todoPhases: plan(3, 13), subagents: roster(2, "started") });
  const field = keyboardField();
  act(() => field.focus());
  viewport.resize(400);
  assert.ok(row(view), "a desktop keeps the row whatever its window does");
});

test("useWorkRowVisible follows the viewport and the keyboard", () => {
  const viewport = phone();
  const hook = renderHook(() => useWorkRowVisible(plan(3, 13), roster(1, "started")));
  assert.deepEqual(hook.result.current, { visible: true, isMobile: true });
  const field = keyboardField();
  act(() => field.focus());
  viewport.resize(400);
  assert.deepEqual(hook.result.current, { visible: false, isMobile: true });
  // Typing to a subagent in the open popover raises the keyboard too: the row it returns to stays.
  assert.equal(renderHook(() => useWorkRowVisible(plan(3, 13), roster(1, "started"), true)).result.current.visible, true);
  act(() => field.blur());
  assert.equal(hook.result.current.visible, true);
  // Without a task or a subagent there is no row, keyboard or not.
  hook.rerender();
  const empty = renderHook(() => useWorkRowVisible([], []));
  assert.deepEqual(empty.result.current, { visible: false, isMobile: true });
});

// ---- the row's width -----------------------------------------------------------

test("a long live status ellipsizes inside its row, and the controls keep their room at phone width", () => {
  phone();
  const status = "Running tools: bash, bash, bash, read, edit, grep, grep, grep and then some more tools with long names";
  const view = renderPanels({ todoPhases: plan(3, 13), liveStatus: status, onMinimize() {}, onShowGoal() {} });
  const grid = view.container.firstElementChild;
  // The track may shrink to nothing: an automatic one grows to the nowrap status and widens the row past the
  // phone, where the transcript box would scroll sideways.
  assert.equal(grid.style.gridTemplateColumns, "minmax(0, 1fr)");
  const live = screen.getByRole("status");
  assert.equal(live.textContent, status);
  const rowElement = row(view);
  assert.equal(rowElement.parentElement, grid);
  const minimize = screen.getByRole("button", { name: "Minimize input" });
  const goal = screen.getByRole("button", { name: "Show goal" });
  assert.equal(minimize.parentElement, rowElement, "the minimize button is a sibling of the row's button, not nested in it");
  assert.equal(minimize.style.position, "absolute");
  assert.equal(goal.style.position, "absolute");
  assert.equal(minimize.style.width, "40px", "a phone's control is 40 px wide");
  assert.equal(parseFloat(minimize.style.width) + parseFloat(goal.style.width), 80);
  assert.equal(rowElement.style.getPropertyValue("--card-header-room"), "80px", "the row keeps the buttons' room free");
});

// ---- the popover's phone controls ----------------------------------------------

test("on a phone the card's Open, Message and Stop controls are at least 40 px", () => {
  phone();
  const subagents = [{ id: "s1", agent: "explore", index: 0, status: "started", source: "live", progress: { durationMs: 60_000, resolvedModel: "m" } }];
  const view = render(React.createElement(WorkPanelBody, { phases: [], summary: workSummary([], subagents, true), events: {}, onSelectSubagent() {}, sessionId: "s", canCommand: true }));
  const buttons = [...view.container.querySelectorAll(".work-card-action")];
  assert.deepEqual(buttons.map((button) => button.getAttribute("aria-label") ?? button.getAttribute("title")), ["Open s1", "Message s1", "Stop s1"]);
  for (const button of buttons) {
    assert.ok(parseFloat(button.style.width) >= 40, `${button.getAttribute("aria-label") ?? button.getAttribute("title")} is at least 40 px wide`);
    assert.ok(parseFloat(button.style.height) >= 40, `${button.getAttribute("aria-label") ?? button.getAttribute("title")} is at least 40 px tall`);
  }
});

test("the popover fits between the chat header and the row when the keyboard opens and in a short landscape window", async () => {
  const viewport = phone({ height: 800, width: 360 });
  const subagents = [{ id: "s1", agent: "explore", index: 0, status: "started", source: "live", progress: { durationMs: 60_000, resolvedModel: "m" } }];
  const view = render(React.createElement("div", { className: "chat-area" },
    React.createElement("div", { className: "composer", style: { position: "relative" } },
      React.createElement("div", { "data-work-row": true }),
      React.createElement("div", { className: "work-popover-anchor" },
        React.createElement("div", null, React.createElement(WorkPopover, {
          phases: [], summary: workSummary([], subagents, true), events: {}, onSelectSubagent() {}, sessionId: "s", canCommand: true, onClose() {},
        }))))));
  const chatArea = view.container.querySelector(".chat-area");
  const composer = view.container.querySelector(".composer");
  const row = view.container.querySelector("[data-work-row]");
  const anchor = view.container.querySelector(".work-popover-anchor");
  const panel = view.container.querySelector(".work-popover");
  chatArea.style.overflowY = "hidden";
  const rect = (top, height, width = 360) => ({ top, left: 0, bottom: top + height, right: width, width, height, x: 0, y: top, toJSON() {} });
  chatArea.getBoundingClientRect = () => rect(44, 756);
  composer.getBoundingClientRect = () => rect(600, 200);
  row.getBoundingClientRect = () => rect(600, 34);
  const settle = async () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  await act(async () => { window.dispatchEvent(new Event("resize")); await new Promise((resolve) => setTimeout(resolve, 30)); });
  assert.equal(anchor.style.bottom, "206px", "the bottom edge sits 6 px above the row");
  assert.equal(panel.style.maxHeight, "480px", "60% of the 800 px visible app height");
  assert.equal(panel.className, "work-popover", "the scrolling surface class");

  // The on-screen keyboard shrinks the visible height to 400: the 60% cap follows the visual viewport.
  viewport.resize(400);
  await settle();
  assert.equal(panel.style.maxHeight, "240px");

  // A short landscape window: the room between the chat header and the row caps it further (200 - 44 - 6 - 8).
  row.getBoundingClientRect = () => rect(200, 34);
  composer.getBoundingClientRect = () => rect(200, 200);
  viewport.resize(300);
  await settle();
  assert.equal(panel.style.maxHeight, "142px");
});

// ---- the transcript floor ------------------------------------------------------

test("a phone keeps a transcript floor; a desktop sets none", () => {
  assert.equal(transcriptMinHeight(true, false), "min(160px, 30dvh)");
  assert.equal(transcriptMinHeight(false, false), 0);
});

test("the floor gives way while an extension request is attached to the composer", () => {
  // The attached question scrolls in the composer's box; a floor would push its
  // Cancel / Submit footer below the fold (#236).
  assert.equal(transcriptMinHeight(true, true), 0);
  assert.equal(transcriptMinHeight(false, true), 0);
});

test("the transcript is never shorter than the attachment chips laid over it plus a line", () => {
  // One row of chips (62 px) on a phone: the usual floor is taller, so nothing changes.
  assert.equal(transcriptMinHeight(true, false, 62), "max(min(160px, 30dvh), 86px)");
  // Two rows (98 px) with the keyboard up outgrow the floor: the box grows, or its clip would cut the top chips.
  assert.equal(transcriptMinHeight(true, false, 98), "max(min(160px, 30dvh), 122px)");
  // A desktop sets no floor of its own, and an attached question drops the phone's; the chips still have to fit.
  assert.equal(transcriptMinHeight(false, false, 98), "122px");
  assert.equal(transcriptMinHeight(true, true, 98), "122px");
});
