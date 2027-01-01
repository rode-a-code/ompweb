import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test, { afterEach } from "node:test";
import React from "react";
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react/pure.js");

const { ComposerPanels } = await import("./ComposerPanels.tsx");
const { translate } = await import("../lib/i18n/index.tsx");

afterEach(cleanup);

/** One phase of `total` tasks: the first `done` completed, the next in progress, the rest pending. */
function plan(done, total, { current = true } = {}) {
  return [{
    name: "Build",
    tasks: Array.from({ length: total }, (_, index) => ({
      content: `task ${index + 1}`,
      status: index < done ? "completed" : index === done && current ? "in_progress" : "pending",
    })),
  }];
}
/** `count` finished subagents (one failed per `failed`), plus `running` live ones. */
function roster(running, finished, failed = 0) {
  return [
    ...Array.from({ length: running }, (_, index) => ({ id: `Runner${index}`, agent: "explore", index, status: "started", source: "live" })),
    ...Array.from({ length: finished }, (_, index) => ({ id: `Done${index}`, agent: "explore", index: running + index, status: index < failed ? "failed" : "completed", source: "live" })),
  ];
}
const rowOf = (view) => view.container.querySelector("[data-work-row]");
const rowButton = (view) => rowOf(view)?.querySelector("button.work-row-button");
function renderPanels(props = {}) {
  return render(React.createElement(ComposerPanels, { todoPhases: [], subagents: [], ...props }));
}

test("renders nothing when there are no tasks or subagents", () => {
  const view = renderPanels({ runActive: true });
  assert.equal(view.container.innerHTML, "");
  // An empty phase is not a task.
  view.rerender(React.createElement(ComposerPanels, { todoPhases: [{ name: "Empty", tasks: [] }], subagents: [], runActive: true }));
  assert.equal(view.container.innerHTML, "");
});

test("a side question keeps Copy for the earlier answer when its follow-up ended without text", () => {
  const record = {
    id: "b1", leafId: null, question: "what is 2+2", answer: "It is 4.", status: "complete", createdAt: 1, updatedAt: 2,
    followUps: [{ question: "and 3+3?", answer: "", status: "cancelled", createdAt: 3, updatedAt: 4 }],
  };
  const view = renderPanels({ btw: { record, onCancel() {}, onFollowUp: async () => true, onClose() {} } });
  assert.ok(screen.getByText("It is 4."));
  assert.ok(screen.getAllByText("Cancelled").length > 0);
  assert.ok(screen.getByRole("button", { name: "Copy answer" }));
  assert.equal(rowOf(view), null, "no row beside it without tasks or subagents");
});

test("under way with subagents: a pill with the working count and the plan's position, without the word task", () => {
  renderPanels({ todoPhases: plan(4, 9), subagents: roster(3, 46), runActive: true });
  const button = rowButton({ container: document.body });
  assert.ok(button.classList.contains("work-pill"));
  assert.equal(button.textContent, "3 working · 5 of 9");
  assert.equal(button.title, "3 working · task 5 of 9");
  assert.equal(button.getAttribute("aria-label"), "3 working · task 5 of 9", "accessible name keeps the full words");
  const spinner = button.querySelector(".work-spinner");
  assert.ok(spinner, "a spinner");
  assert.equal(spinner.classList.contains("is-still"), false, "moving");
});

test("under way with no subagent: the pill names the task instead of counting workers", () => {
  renderPanels({ todoPhases: plan(4, 9), runActive: true });
  const button = rowButton({ container: document.body });
  assert.equal(button.textContent, "5 of 9: task 5");
  assert.equal(button.title, "Task 5 of 9: task 5");
  assert.equal(button.getAttribute("aria-label"), "Task 5 of 9: task 5");
});

test("nothing under way, all done: a quiet row with the check, short words, failures included, full words for the name", () => {
  renderPanels({ todoPhases: plan(9, 9), subagents: roster(0, 47, 2) });
  const button = rowButton({ container: document.body });
  assert.ok(button.classList.contains("work-quiet"));
  assert.equal(button.classList.contains("is-unfinished"), false);
  assert.equal(button.textContent, "9 of 9 done · 47 subs finished · 2 failed");
  assert.equal(button.title, "9 of 9 tasks done · 47 subagents finished · 2 failed");
  assert.equal(button.getAttribute("aria-label"), "9 of 9 tasks done · 47 subagents finished · 2 failed");
  assert.equal(button.querySelector(".work-spinner"), null);
});

test("an unfinished plan without a run keeps its place with the list icon", () => {
  renderPanels({ todoPhases: plan(4, 13) });
  const button = rowButton({ container: document.body });
  assert.ok(button.classList.contains("is-unfinished"));
  assert.equal(button.textContent, "4 of 13 done");
  assert.equal(button.title, "4 of 13 tasks done");
  assert.equal(button.getAttribute("aria-label"), "4 of 13 tasks done");
});

test("subagents alone: the count, working or finished, in the right plural form", () => {
  const view = renderPanels({ subagents: roster(3, 10), runActive: true });
  assert.equal(rowButton(view).textContent, "3 working");
  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: roster(0, 1, 1) }));
  assert.equal(rowButton(view).textContent, "1 sub finished · 1 failed");
  assert.equal(rowButton(view).title, "1 subagent finished · 1 failed");
  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: roster(0, 3, 1) }));
  assert.equal(rowButton(view).textContent, "3 subs finished · 1 failed");
  assert.equal(rowButton(view).title, "3 subagents finished · 1 failed");
});

test("a live status that is not a run sits in the row instead of its text", () => {
  renderPanels({ todoPhases: plan(13, 13), subagents: roster(0, 3), liveStatus: "Running command..." });
  const status = screen.getByRole("status");
  assert.equal(status.textContent, "Running command...");
  assert.ok(rowOf({ container: document.body }).contains(status), "hosted by the row");
  assert.doesNotMatch(rowButton({ container: document.body }).textContent, /tasks done|finished/);
});

test("the row keeps one fixed height and stays the same element through every state", () => {
  const view = renderPanels({ todoPhases: plan(4, 9), subagents: roster(3, 46), runActive: true });
  const first = rowOf(view);
  assert.equal(first.style.height, "34px", "the header height plus the border above and below");
  const states = [
    { todoPhases: plan(4, 9), subagents: [], runActive: true },
    { todoPhases: plan(9, 9), subagents: roster(0, 46, 2) },
    { todoPhases: plan(4, 13), subagents: [], liveStatus: "Running command..." },
    { todoPhases: plan(4, 9), subagents: roster(1, 0), runActive: false },
  ];
  for (const state of states) {
    view.rerender(React.createElement(ComposerPanels, { subagents: [], ...state }));
    assert.equal(rowOf(view), first, `the row is not remounted for ${JSON.stringify(Object.keys(state))}`);
    assert.equal(first.style.height, "34px");
  }
});

test("the row toggles the in-chat work popover and points at it", () => {
  const toggled = [];
  const view = renderPanels({ todoPhases: plan(3, 9), onTogglePanel: () => toggled.push(1), panelOpen: false });
  const button = rowButton(view);
  assert.equal(button.getAttribute("aria-haspopup"), null, "the popover is not a dialog");
  assert.equal(button.getAttribute("aria-controls"), "work-popover");
  assert.equal(button.getAttribute("aria-expanded"), "false");
  fireEvent.click(button);
  assert.deepEqual(toggled, [1]);

  view.rerender(React.createElement(ComposerPanels, { todoPhases: plan(3, 9), subagents: [], onTogglePanel: () => toggled.push(2), panelOpen: true }));
  assert.equal(rowButton(view).getAttribute("aria-expanded"), "true");
  fireEvent.click(rowButton(view));
  assert.deepEqual(toggled, [1, 2]);
});

test("the pill's time during a run is the run status line's clock, last and out of the title", () => {
  const view = renderPanels({ todoPhases: plan(4, 9), subagents: roster(3, 46), runActive: true, runStartedAt: Date.now() - 72_000 });
  const button = rowButton(view);
  assert.equal(button.textContent, "3 working · 5 of 9 · 1m 12s");
  assert.equal(button.title, "3 working · task 5 of 9", "the time is not in the tooltip");
  assert.equal(button.getAttribute("aria-label"), "3 working · task 5 of 9", "the accessible name keeps the full words and no elapsed time");
  assert.equal(button.querySelector("[aria-live]"), null, "no live region");
  assert.equal(button.querySelector(".work-pill-time").textContent, " · 1m 12s");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: plan(0, 8), subagents: [], runActive: true, runStartedAt: Date.now() - 52_000 }));
  const taskButton = rowButton(view);
  assert.equal(taskButton.textContent, "1 of 8: task 1 · 52s");
  assert.equal(taskButton.title, "Task 1 of 8: task 1");
  const ellipsis = taskButton.querySelector(".work-ellipsis");
  const time = taskButton.querySelector(".work-pill-time");
  assert.equal(ellipsis.textContent, " task 1", "long task text ellipsizes before the time");
  assert.equal(time.textContent, " · 52s");
  assert.equal(ellipsis.contains(time), false, "the time is outside the part that can be cut off");
});

test("with no run status line the pill times the earliest running subagent; a saved copy has no time", () => {
  const now = Date.now();
  const running = [
    { id: "newer", agent: "explore", index: 0, status: "started", source: "live", lastUpdate: now - 5_000, progress: { durationMs: 30_000 } },
    { id: "older", agent: "explore", index: 1, status: "started", source: "live", lastUpdate: now - 5_000, progress: { durationMs: 60_000 } },
  ];
  const view = renderPanels({ subagents: running, runActive: false });
  assert.equal(rowButton(view).textContent, "2 working · 1m 5s", "the earliest start, from the same duration and lastUpdate the cards tick with");
  assert.equal(rowButton(view).title, "2 working");
  // During a run the run status line's clock wins over the subagents.
  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: running, runActive: true, runStartedAt: Date.now() - 10_000 }));
  assert.equal(rowButton(view).textContent, "2 working · 10s");
  // The saved copy is still: no time and no trailing separator.
  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: running, runActive: true, runStartedAt: Date.now() - 10_000, still: true }));
  assert.equal(rowButton(view).textContent, "2 working");
  // Nothing known: no time and no trailing separator either.
  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: roster(2, 0), runActive: true }));
  assert.equal(rowButton(view).textContent, "2 working");
});

test("the composer's chevron and goal icon sit at the row's right end, over it, with their room reserved", () => {
  const view = renderPanels({ todoPhases: plan(3, 9), onMinimize() {}, onShowGoal() {} });
  const row = rowOf(view);
  assert.equal(row.style.getPropertyValue("--card-header-room"), "72px", "two controls' worth");
  const minimize = screen.getByRole("button", { name: translate("chatWindow.minimizeComposer") });
  const goal = screen.getByRole("button", { name: translate("chatInput.showGoal") });
  assert.ok(minimize.classList.contains("composer-minimize"));
  assert.equal(row.contains(minimize) && row.contains(goal), true, "siblings of the row's own button");
  assert.equal(rowButton(view).contains(minimize), false, "not nested in the button that opens the popover");
  assert.equal(minimize.style.position, "absolute");
  assert.equal(goal.style.position, "absolute");
  assert.equal(minimize.style.right, "1px");
  assert.equal(goal.style.right, "37px", "left of the chevron");
  assert.equal(minimize.style.height, "32px", "inside the 34 px row");
  assert.equal(parseFloat(minimize.style.width) + parseFloat(goal.style.width), 72);
});
