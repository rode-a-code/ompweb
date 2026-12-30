import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
const { act, cleanup, render, renderHook, screen } = await import("@testing-library/react/pure.js");

const { ComposerPanels, composerCardVisibility, transcriptMinHeight, useComposerCardVisibility } = await import("./ComposerPanels.tsx");
const { stubDesktop, stubPhone } = await import("../tests/mobile-viewport.mjs");

const cleanups = [];
afterEach(() => {
  cleanup();
  while (cleanups.length > 0) cleanups.pop()();
  document.body.replaceChildren();
  localStorage.clear();
  // Collapsible headers scroll their active row into view.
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
  return render(React.createElement(ComposerPanels, { todoPhases: [], subagents: [], onSelectSubagent() {}, ...props }));
}

const tasksCard = () => screen.queryByRole("region", { name: "Tasks" });
const subagentsCard = () => screen.queryByRole("region", { name: "Subagents" });

function keyboardField() {
  const field = document.body.appendChild(document.createElement("textarea"));
  return field;
}

// ---- finished cards on a phone -------------------------------------------------

test("a phone drops a fully complete Tasks card and keeps an unfinished one", () => {
  phone();
  const view = renderPanels({ todoPhases: plan(13, 13) });
  assert.equal(tasksCard(), null);
  assert.equal(view.container.innerHTML, "", "nothing is left to mount above the composer");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: plan(12, 13), subagents: [], onSelectSubagent() {} }));
  assert.ok(tasksCard(), "12 of 13 is still work in progress");
  assert.equal(screen.getByLabelText("Tasks", { selector: "section" }).textContent.includes("12/13 complete"), true);

  view.rerender(React.createElement(ComposerPanels, { todoPhases: plan(13, 13), subagents: [], onSelectSubagent() {} }));
  assert.equal(tasksCard(), null, "finishing the last task takes the card away again");
});

test("a phone drops a fully settled Subagents card and keeps one with a runner", () => {
  phone();
  const view = renderPanels({ subagents: roster(9, "completed") });
  assert.equal(subagentsCard(), null);
  assert.equal(view.container.innerHTML, "");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: [...roster(8, "completed"), { ...roster(1, "started")[0], id: "runner" }], onSelectSubagent() {} }));
  assert.ok(subagentsCard(), "one subagent still runs");

  // Failed and aborted runs are settled too; only a live `started` one is not.
  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: [...roster(2, "failed"), ...roster(2, "aborted")], onSelectSubagent() {} }));
  assert.equal(subagentsCard(), null);
  // A replayed history entry never runs, whatever its last status says.
  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: roster(2, "started", { source: "history" }), onSelectSubagent() {} }));
  assert.equal(subagentsCard(), null);
});

test("a desktop keeps finished cards, as before", () => {
  desktop();
  renderPanels({ todoPhases: plan(13, 13), subagents: roster(9, "completed") });
  assert.ok(tasksCard());
  assert.ok(subagentsCard());
  assert.ok(screen.getByText("13/13 complete"));
  assert.ok(screen.getByText("9/9 complete"));
});

test("a plan without tasks is not a finished plan", () => {
  assert.deepEqual(
    composerCardVisibility([{ name: "Empty", tasks: [] }], [], { isMobile: true, keyboardOpen: false }),
    { todo: true, subagents: false },
  );
});

test("a phone with one live status keeps it on the card that is left to host it", () => {
  phone();
  renderPanels({ todoPhases: plan(13, 13), subagents: [...roster(1, "started")], liveStatus: "Thinking" });
  assert.equal(tasksCard(), null, "the finished plan is gone, so it cannot host the status");
  const status = screen.getByRole("status");
  assert.equal(status.textContent, "Thinking");
  assert.ok(subagentsCard()?.contains(status), "the Subagents row hosts it");
});

test("a phone with no card left shows no status here: the composer's own bar carries it", () => {
  phone();
  const view = renderPanels({ todoPhases: plan(13, 13), subagents: roster(3, "completed"), liveStatus: "Thinking" });
  assert.equal(view.container.innerHTML, "");
  assert.equal(screen.queryByRole("status"), null);
  assert.deepEqual(
    composerCardVisibility(plan(13, 13), roster(3, "completed"), { isMobile: true, keyboardOpen: false }),
    { todo: false, subagents: false },
    "ChatWindow reads this to keep the standalone status bar",
  );
});

// ---- the soft keyboard ---------------------------------------------------------

test("the open phone keyboard hides unfinished cards too, and closing it brings them back", () => {
  const viewport = phone();
  renderPanels({ todoPhases: plan(3, 13), subagents: roster(2, "started"), liveStatus: "Thinking" });
  assert.ok(tasksCard());
  assert.ok(subagentsCard());
  assert.equal(screen.getByRole("status").textContent, "Thinking");

  const field = keyboardField();
  act(() => field.focus());
  viewport.resize(400);
  assert.equal(tasksCard(), null);
  assert.equal(subagentsCard(), null);
  assert.equal(screen.queryByRole("status"), null, "no host row: the composer's bar takes over");

  act(() => field.blur());
  assert.ok(tasksCard());
  assert.ok(subagentsCard());
});

test("a focused field without a shrunken viewport (hardware keyboard) keeps the cards", () => {
  phone();
  renderPanels({ todoPhases: plan(3, 13), subagents: roster(2, "started") });
  act(() => keyboardField().focus());
  assert.ok(tasksCard());
  assert.ok(subagentsCard());
});

test("the keyboard strips cards only at phone width", () => {
  assert.deepEqual(composerCardVisibility(plan(3, 13), roster(2, "started"), { isMobile: false, keyboardOpen: true }), { todo: true, subagents: true });
  assert.deepEqual(composerCardVisibility(plan(3, 13), roster(2, "started"), { isMobile: true, keyboardOpen: true }), { todo: false, subagents: false });
  assert.deepEqual(composerCardVisibility([], [], { isMobile: true, keyboardOpen: false }), { todo: false, subagents: false });
});

test("useComposerCardVisibility follows the viewport and reports the breakpoint", () => {
  const viewport = phone();
  const hook = renderHook(() => useComposerCardVisibility(plan(3, 13), roster(1, "started")));
  assert.deepEqual(hook.result.current, { todo: true, subagents: true, isMobile: true });
  const field = keyboardField();
  act(() => field.focus());
  viewport.resize(400);
  assert.deepEqual(hook.result.current, { todo: false, subagents: false, isMobile: true });
});

// ---- expanded height -----------------------------------------------------------

function bodies() {
  return [tasksCard(), subagentsCard()].map((card) => card.querySelector(".animate-slide-down"));
}

test("expanded cards scroll inside a lower cap at phone width", () => {
  phone();
  renderPanels({ todoPhases: plan(3, 13), subagents: roster(2, "started"), defaultExpanded: true });
  const [todoBody, agentBody] = bodies();
  assert.equal(todoBody.style.maxHeight, "min(120px, 30dvh)");
  assert.equal(agentBody.style.maxHeight, "min(120px, 30dvh)");
  assert.equal(todoBody.style.overflowY, "auto");
  assert.equal(agentBody.style.overflowY, "auto");
});

test("expanded cards keep the desktop cap on a desktop", () => {
  desktop();
  renderPanels({ todoPhases: plan(3, 13), subagents: roster(2, "started"), defaultExpanded: true });
  const [todoBody, agentBody] = bodies();
  assert.equal(todoBody.style.maxHeight, "min(30vh, 240px)");
  assert.equal(agentBody.style.maxHeight, "min(30vh, 240px)");
});

// ---- the cards' width -----------------------------------------------------------

test("a long live status ellipsizes inside its card instead of pushing the count and the header controls off a phone", () => {
  phone();
  const status = "Running tools: bash, bash, bash, read, edit, grep, grep, grep and then some more tools with long names";
  const view = renderPanels({ todoPhases: plan(3, 13), liveStatus: status, onMinimize() {}, onShowGoal() {} });
  const grid = view.container.firstElementChild;
  // The track may shrink to nothing: an automatic one grows to the nowrap status and widens the card past the
  // phone, where the transcript box would scroll sideways.
  assert.equal(grid.style.gridTemplateColumns, "minmax(0, 1fr)");
  const live = screen.getByRole("status");
  assert.equal(live.textContent, status);
  assert.equal(live.style.textOverflow, "ellipsis");
  assert.equal(live.style.whiteSpace, "nowrap");
  const card = screen.getByRole("region", { name: "Tasks" });
  const wrapper = card.parentElement;
  assert.equal(wrapper.parentElement, grid);
  assert.equal(wrapper.style.position, "relative");
  const minimize = screen.getByRole("button", { name: "Minimize input" });
  assert.equal(minimize.parentElement, wrapper, "the minimize button is a sibling of the card, not nested in its header");
  assert.equal(minimize.style.position, "absolute");
  const goal = screen.getByRole("button", { name: "Show goal" });
  assert.equal(goal.style.position, "absolute");
  const taken = parseFloat(minimize.style.width) + parseFloat(goal.style.width);
  assert.equal(wrapper.style.getPropertyValue("--card-header-room"), `${taken}px`, "the header keeps the buttons' room free");
  const header = card.querySelector("button");
  assert.equal(header.style.height, minimize.style.height, "the buttons are as tall as the header");
  assert.equal(header.style.paddingRight, "calc(12px + var(--card-header-room, 0px))");
  assert.ok(wrapper.contains(screen.getByText("3/13 complete")), "and the count inside it");
});

test("an expanded card's body spans the full card, with the controls out of flow over the header", () => {
  phone();
  renderPanels({
    todoPhases: plan(3, 13),
    subagents: roster(1, "started"),
    defaultExpanded: true,
    onMinimize() {},
    onShowGoal() {},
  });
  const todoCard = tasksCard();
  const todoWrapper = todoCard.parentElement;
  assert.equal(todoWrapper.style.getPropertyValue("--card-header-room"), "0px", "not the lowest card: no room reserved");
  assert.equal(todoWrapper.contains(screen.queryByRole("button", { name: "Minimize input" })), false);
  assert.equal(todoCard.querySelector("button").style.paddingRight, "calc(12px + var(--card-header-room, 0px))");
  assert.equal(todoCard.parentElement, todoWrapper, "the todo card is the full-width child");

  const agentsCard = subagentsCard();
  const agentsWrapper = agentsCard.parentElement;
  assert.equal(agentsWrapper.style.position, "relative");
  const minimize = screen.getByRole("button", { name: "Minimize input" });
  assert.equal(minimize.parentElement, agentsWrapper);
  assert.equal(agentsCard.contains(minimize), false, "not inside the card or its header button");
  assert.equal(minimize.style.position, "absolute");
  assert.equal(agentsWrapper.contains(screen.getByRole("button", { name: "Show goal" })), true);
  const body = agentsCard.querySelector(".animate-slide-down");
  assert.ok(body, "expanded body renders");
  assert.equal(body.parentElement, agentsCard, "the body is not inside a narrowed column beside the controls");
  assert.equal(agentsCard.parentElement, agentsWrapper);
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
