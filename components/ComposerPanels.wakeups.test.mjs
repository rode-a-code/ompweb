import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test, { afterEach } from "node:test";
import React from "react";
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react/pure.js");

const { ComposerPanels } = await import("./ComposerPanels.tsx");
const { WorkPanelBody } = await import("./WorkPanel.tsx");
const { translate } = await import("../lib/i18n/index.tsx");
const { workSummary } = await import("../lib/work-summary.ts");

afterEach(cleanup);

const FIXED = new Date(2026, 11, 30, 12, 0, 0);
const at = (day, hour, minute) => new Date(2026, 11, day, hour, minute, 0).getTime();
const wakeup = (id, dueAt, note = "") => ({ id, dueAt, createdAt: dueAt - 60_000, note });
const plan = (done, total) => [{
  name: "Build",
  tasks: Array.from({ length: total }, (_, index) => ({
    content: `task ${index + 1}`,
    status: index < done ? "completed" : index === done ? "in_progress" : "pending",
  })),
}];
const rowButton = (view) => view.container.querySelector("button.work-row-button");

function bodyProps(overrides = {}) {
  return {
    phases: [],
    summary: workSummary([], [], false),
    events: {},
    onSelectSubagent() {},
    sessionId: "s1",
    canCommand: true,
    still: false,
    wakeups: [],
    wakeupsPaused: false,
    onWakeupAction: async () => null,
    wakeupsEnabled: true,
    ...overrides,
  };
}

test("the quiet row shows today, tomorrow, weekday, date, several, past due, paused and the note only", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: FIXED.getTime() });
  const dueToday = at(30, 23, 50);
  const completed = plan(9, 9);
  const view = render(React.createElement(ComposerPanels, { todoPhases: completed, subagents: [], wakeups: [wakeup("today", dueToday)] }));
  assert.equal(rowButton(view).textContent, "Wakes up at 11:50 PM · 9 of 9 tasks done");
  assert.ok(rowButton(view).querySelector("svg.lucide-alarm-clock"), "a wake-up comes first, with its alarm clock");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: completed, subagents: [], wakeups: [wakeup("tomorrow", at(31, 7, 0))] }));
  assert.equal(rowButton(view).textContent, "Wakes up tomorrow 07:00 AM · 9 of 9 tasks done");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: completed, subagents: [], wakeups: [wakeup("weekday", new Date(2027, 0, 2, 7, 0).getTime())] }));
  assert.equal(rowButton(view).textContent, "Wakes up Sat 07:00 AM · 9 of 9 tasks done");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: completed, subagents: [], wakeups: [wakeup("date", new Date(2027, 0, 20, 7, 0).getTime())] }));
  assert.equal(rowButton(view).textContent, "Wakes up Jan 20 07:00 AM · 9 of 9 tasks done");

  view.rerender(React.createElement(ComposerPanels, {
    todoPhases: completed,
    subagents: [],
    wakeups: [wakeup("one", dueToday), wakeup("two", at(30, 23, 55)), wakeup("three", at(30, 23, 58))],
  }));
  assert.equal(rowButton(view).textContent, "Wakes up at 11:50 PM +2 · 9 of 9 tasks done");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: [], wakeups: [wakeup("note", dueToday, "Check the deploy\nSecond line")] }));
  assert.equal(rowButton(view).textContent, "Wakes up at 11:50 PM · Check the deploy");
  assert.ok(rowButton(view).querySelector("svg.lucide-alarm-clock"), "a wake-up alone carries the alarm clock");
  assert.equal(view.container.querySelector("[data-work-row]").style.height, "34px");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: [], wakeups: [wakeup("note", dueToday, "Check the deploy")], still: true }));
  assert.equal(rowButton(view).textContent, "Wakes up at 11:50 PM · Check the deploy", "the saved copy still shows the wake-up");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: [], wakeups: [wakeup("late", at(30, 11, 0), "missed")] }));
  assert.equal(rowButton(view).textContent, "Waking up…");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: completed, subagents: [], wakeups: [wakeup("paused", dueToday)], wakeupsPaused: true }));
  assert.equal(rowButton(view).textContent, "Wake-up paused, Agent tools are off · 9 of 9 tasks done");
});

test("while work runs the pill is unchanged and the wake-up stays out of it", () => {
  const withWakeup = render(React.createElement(ComposerPanels, {
    todoPhases: plan(4, 9),
    subagents: [],
    runActive: true,
    wakeups: [wakeup("w", Date.now() + 3_600_000)],
  }));
  const plain = render(React.createElement(ComposerPanels, { todoPhases: plan(4, 9), subagents: [], runActive: true }));
  const first = rowButton(withWakeup);
  const second = rowButton(plain);
  assert.ok(first.classList.contains("work-pill"));
  assert.equal(first.textContent, second.textContent);
  assert.equal(first.title, second.title);
  assert.equal(first.className, second.className);
  assert.equal(first.innerHTML, second.innerHTML);
});

test("the row's time carries the full date in its title and the button names the wake-up", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: FIXED.getTime() });
  const dueAt = at(30, 23, 50);
  render(React.createElement(ComposerPanels, { todoPhases: plan(9, 9), subagents: [], wakeups: [wakeup("w", dueAt)] }));
  const button = screen.getByRole("button", { name: "Wakes up at 11:50 PM · 9 of 9 tasks done" });
  const time = button.querySelector("[data-wakeup-time]");
  assert.ok(time);
  assert.equal(time.getAttribute("title"), new Date(dueAt).toLocaleString("en"));
});

test("the row re-renders at the wake-up's due time, not every second", (t) => {
  const start = FIXED.getTime();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  const view = render(React.createElement(ComposerPanels, {
    todoPhases: [],
    subagents: [],
    wakeups: [wakeup("w", start + 5_000)],
  }));
  assert.equal(rowButton(view).textContent, "Wakes up at 12:00 PM");
  act(() => t.mock.timers.tick(2_000));
  assert.equal(rowButton(view).textContent, "Wakes up at 12:00 PM");
  act(() => t.mock.timers.tick(3_100));
  assert.equal(rowButton(view).textContent, "Waking up…");
});

test("the opened view shows the wake-up section with countdown, note, and active buttons", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: FIXED.getTime() });
  const dueAt = FIXED.getTime() + (4 * 60 + 19) * 60_000;
  const calls = [];
  const view = render(React.createElement(WorkPanelBody, bodyProps({
    wakeups: [wakeup("w1", dueAt, "Check **the deploy**\nsecond line")],
    onWakeupAction: async (id, action) => { calls.push([id, action]); return null; },
  })));
  const section = view.container.querySelector(".work-wakeups");
  assert.ok(section);
  assert.equal(section.getAttribute("aria-label"), "Wake-ups");
  assert.equal(view.container.querySelector(".work-head").textContent, "Wake-ups");
  assert.doesNotMatch(view.container.querySelector(".work-head").textContent, /0 subagents finished/);
  assert.match(section.textContent, /Wakes up at/);
  assert.match(section.textContent, /in 4h 19m/);
  assert.match(section.textContent, /Check \*\*the deploy\*\*/);
  const note = section.querySelector(".work-wakeup-note");
  assert.equal(note.textContent, "Check **the deploy**\nsecond line", "plain text keeps its line breaks");
  assert.equal(note.getAttribute("aria-expanded"), "false");
  fireEvent.click(note);
  assert.equal(note.getAttribute("aria-expanded"), "true");
  assert.ok(note.classList.contains("is-open"));
  assert.equal(within(section).getByRole("button", { name: "Wake now" }).disabled, false);
  assert.equal(within(section).getByRole("button", { name: "Cancel" }).disabled, false);
});

test("Wake now and Cancel (second tap confirms) post once, disable both while pending, and show failures", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: FIXED.getTime() });
  const dueAt = FIXED.getTime() + 3_600_000;
  const calls = [];
  let release;
  const view = render(React.createElement(WorkPanelBody, bodyProps({
    wakeups: [wakeup("w1", dueAt, "Wait")],
    onWakeupAction: (id, action) => {
      calls.push([id, action]);
      return new Promise((resolve) => { release = resolve; });
    },
  })));
  const wakeNow = screen.getByRole("button", { name: "Wake now" });
  const cancel = screen.getByRole("button", { name: "Cancel" });
  fireEvent.click(wakeNow);
  assert.deepEqual(calls, [["w1", "now"]]);
  assert.equal(wakeNow.disabled, true);
  assert.equal(cancel.disabled, true);
  await act(async () => release(null));
  assert.equal(wakeNow.disabled, false);

  fireEvent.click(cancel);
  assert.equal(cancel.textContent, "Cancel?");
  assert.deepEqual(calls, [["w1", "now"]], "the first tap only arms");
  fireEvent.click(cancel);
  assert.deepEqual(calls, [["w1", "now"], ["w1", "cancel"]]);
  assert.equal(wakeNow.disabled, true);
  await act(async () => release(null));

  const errors = [
    ["wakeup_sending", "That wake-up is being sent right now."],
    ["wakeup_not_found", "That wake-up is no longer pending."],
    ["agent_tools_disabled", "Agent tools are off, so omp-web sends no wake-ups."],
    ["invalid_wakeup_action", "The request must name a wake-up and cancel it or wake it now."],
  ];
  for (const [, message] of errors) {
    view.rerender(React.createElement(WorkPanelBody, bodyProps({
      wakeups: [wakeup("w1", dueAt, "Wait")],
      onWakeupAction: async () => message,
    })));
    fireEvent.click(screen.getByRole("button", { name: "Wake now" }));
    await act(async () => {});
    assert.equal(within(view.container.querySelector(".work-wakeup")).getByRole("alert").textContent, message);
  }
});

test("on the saved copy both wake-up buttons are off and post nothing", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: FIXED.getTime() });
  let called = 0;
  const view = render(React.createElement(WorkPanelBody, bodyProps({
    wakeups: [wakeup("w1", FIXED.getTime() + 3_600_000, "Wait")],
    still: true,
    wakeupsEnabled: false,
    onWakeupAction: async () => { called += 1; return null; },
  })));
  const buttons = within(view.container.querySelector(".work-wakeups")).getAllByRole("button", { name: /Wake now|Cancel/ });
  assert.equal(buttons.length, 2);
  for (const button of buttons) {
    assert.equal(button.disabled, true);
    fireEvent.click(button);
  }
  await act(async () => {});
  assert.equal(called, 0);
});

test("wake-up actions meet the 40 px phone target and the section sits under running cards, above finished", () => {
  const oldMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  try {
    const running = { id: "run1", agent: "explore", index: 0, status: "started", source: "live" };
    const done = { id: "done1", agent: "explore", index: 1, status: "completed", source: "live" };
    const view = render(React.createElement(WorkPanelBody, bodyProps({
      summary: workSummary([], [running, done], true),
      wakeups: [wakeup("w1", FIXED.getTime() + 60_000, "Wait")],
    })));
    const buttons = within(view.container.querySelector(".work-wakeups")).getAllByRole("button", { name: /Wake now|Cancel/ });
    for (const button of buttons) assert.equal(button.style.minHeight, "40px");
    const cards = view.container.querySelector(".work-cards");
    const wakeups = view.container.querySelector(".work-wakeups");
    const finished = view.container.querySelector(".work-fold");
    assert.ok(cards && wakeups && finished);
    assert.ok(cards.compareDocumentPosition(wakeups) & Node.DOCUMENT_POSITION_FOLLOWING);
    assert.ok(wakeups.compareDocumentPosition(finished) & Node.DOCUMENT_POSITION_FOLLOWING);
  } finally {
    cleanup();
    window.matchMedia = oldMatchMedia;
  }
});

test("the opened view shows the paused hint when Agent tools is off", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: FIXED.getTime() });
  const view = render(React.createElement(WorkPanelBody, bodyProps({
    wakeups: [wakeup("w1", FIXED.getTime() + 60_000, "Wait")],
    wakeupsPaused: true,
  })));
  assert.equal(view.container.querySelector(".work-wakeups-paused").textContent, translate("work.wakeupPaused"));
});
