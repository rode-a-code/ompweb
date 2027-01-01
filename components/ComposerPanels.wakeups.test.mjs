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

test("the quiet row with tasks uses short words before the wake part, keeps full words in its name, and still shows a lone wake-up as before", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: FIXED.getTime() });
  const dueToday = at(30, 23, 50);
  const completed = plan(9, 9);
  const view = render(React.createElement(ComposerPanels, { todoPhases: completed, subagents: [], wakeups: [wakeup("today", dueToday)] }));
  assert.equal(rowButton(view).textContent, "9 of 9 done · 11:50 PM");
  assert.equal(rowButton(view).title, "9 of 9 tasks done · Wakes up at 11:50 PM");
  assert.equal(rowButton(view).getAttribute("aria-label"), "9 of 9 tasks done · Wakes up at 11:50 PM");
  assert.ok(rowButton(view).querySelector("svg.lucide-check"), "the check leads, not the alarm clock");
  assert.ok(rowButton(view).querySelector(".work-quiet-wake svg.lucide-alarm-clock"), "the wake part carries the alarm clock");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: completed, subagents: [], wakeups: [wakeup("tomorrow", at(31, 7, 0))] }));
  assert.equal(rowButton(view).textContent, "9 of 9 done · tomorrow 07:00 AM");
  assert.equal(rowButton(view).title, "9 of 9 tasks done · Wakes up tomorrow 07:00 AM");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: completed, subagents: [], wakeups: [wakeup("weekday", new Date(2027, 0, 2, 7, 0).getTime())] }));
  assert.equal(rowButton(view).textContent, "9 of 9 done · Sat 07:00 AM");
  assert.equal(rowButton(view).title, "9 of 9 tasks done · Wakes up Sat 07:00 AM");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: completed, subagents: [], wakeups: [wakeup("date", new Date(2027, 0, 20, 7, 0).getTime())] }));
  assert.equal(rowButton(view).textContent, "9 of 9 done · Jan 20 07:00 AM");
  assert.equal(rowButton(view).title, "9 of 9 tasks done · Wakes up Jan 20 07:00 AM");

  view.rerender(React.createElement(ComposerPanels, {
    todoPhases: completed,
    subagents: [],
    wakeups: [wakeup("one", dueToday), wakeup("two", at(30, 23, 55)), wakeup("three", at(30, 23, 58))],
  }));
  assert.equal(rowButton(view).textContent, "9 of 9 done · 11:50 PM +2");
  assert.equal(rowButton(view).title, "9 of 9 tasks done · Wakes up at 11:50 PM +2");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: [], wakeups: [wakeup("note", dueToday, "Check the deploy\nSecond line")] }));
  assert.equal(rowButton(view).textContent, "Wakes up at 11:50 PM · Check the deploy");
  assert.ok(rowButton(view).querySelector("svg.lucide-alarm-clock"), "a wake-up alone keeps the full wording and the alarm clock");
  assert.equal(view.container.querySelector("[data-work-row]").style.height, "34px");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: [], wakeups: [wakeup("note", dueToday, "Check the deploy")], still: true }));
  assert.equal(rowButton(view).textContent, "Wakes up at 11:50 PM · Check the deploy", "the saved copy still shows the wake-up");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: [], wakeups: [wakeup("late", at(30, 11, 0), "missed")] }));
  assert.equal(rowButton(view).textContent, "Waking up…");
  view.rerender(React.createElement(ComposerPanels, { todoPhases: [], subagents: [], wakeups: [wakeup("late", at(30, 11, 0), "missed"), wakeup("next", dueToday)] }));
  assert.equal(rowButton(view).textContent, "Waking up… +1");

  view.rerender(React.createElement(ComposerPanels, { todoPhases: completed, subagents: [], wakeups: [wakeup("paused", dueToday)], wakeupsPaused: true }));
  assert.equal(rowButton(view).textContent, "9 of 9 done · paused");
  assert.equal(rowButton(view).title, "9 of 9 tasks done · Wake-up paused, Agent tools are off");
  assert.equal(rowButton(view).querySelector(".work-quiet-wake > span:last-child").getAttribute("title"), "Wake-up paused, Agent tools are off");
});

test("the stopped row with tasks and subagents keeps short words and a never-cut wake part; its name keeps the full words", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: FIXED.getTime() });
  const dueAt = at(30, 23, 50);
  const done = Array.from({ length: 94 }, (_, index) => ({ id: `Done${index}`, agent: "explore", index, status: index < 2 ? "failed" : "completed", source: "live" }));
  const view = render(React.createElement(ComposerPanels, {
    todoPhases: plan(10, 10),
    subagents: done,
    wakeups: [wakeup("w", dueAt)],
  }));
  const button = rowButton(view);
  assert.equal(button.textContent, "10 of 10 done · 94 subs finished · 2 failed · 11:50 PM");
  assert.equal(button.title, "10 of 10 tasks done · 94 subagents finished · 2 failed · Wakes up at 11:50 PM");
  assert.equal(button.getAttribute("aria-label"), button.title);
  assert.ok(button.querySelector("svg.lucide-check"), "a check leads");
  assert.equal(button.querySelector(".work-icon.lucide-alarm-clock"), null, "the leading icon is no longer the alarm clock");
  const wake = button.querySelector(".work-quiet-wake");
  assert.ok(wake, "the wake part sits after the text");
  assert.equal(wake.parentElement.className, "work-quiet-summary");
});

test("stopped row due and paused wake parts: short words, full sentences in the tooltip", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: FIXED.getTime() });
  const view = render(React.createElement(ComposerPanels, { todoPhases: plan(9, 9), subagents: [], wakeups: [wakeup("late", at(30, 11, 0))] }));
  assert.equal(rowButton(view).textContent, "9 of 9 done · Waking up…");
  assert.equal(rowButton(view).title, "9 of 9 tasks done · Waking up…");
  view.rerender(React.createElement(ComposerPanels, { todoPhases: plan(9, 9), subagents: [], wakeups: [wakeup("paused", at(30, 23, 50))], wakeupsPaused: true }));
  assert.equal(rowButton(view).textContent, "9 of 9 done · paused");
  assert.equal(rowButton(view).title, "9 of 9 tasks done · Wake-up paused, Agent tools are off");
  assert.ok(rowButton(view).querySelector("svg.lucide-check"), "the check still leads while paused");
});

test("while work runs the pill ends with the wake-up's alarm clock and (when measured to fit) its time", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: FIXED.getTime() });
  const dueAt = at(30, 23, 50);
  const running = [
    { id: "r1", agent: "explore", index: 0, status: "started", source: "live" },
    { id: "r2", agent: "explore", index: 1, status: "started", source: "live" },
  ];
  const renderWith = (props) => render(React.createElement(ComposerPanels, { todoPhases: plan(4, 9), subagents: running, runActive: true, wakeups: [wakeup("w", dueAt)], ...props }));
  const view = renderWith();
  const button = rowButton(view);
  assert.ok(button.classList.contains("work-pill"));
  assert.equal(button.title, "2 working · task 5 of 9 · Wakes up at 11:50 PM");
  assert.equal(button.getAttribute("aria-label"), button.title, "the accessible name keeps the full words plus the wake-up sentence");
  assert.ok(button.querySelector(".work-pill-wake-lead svg.lucide-alarm-clock"), "the alarm clock stays");
  assert.equal(button.querySelector(".work-pill-wake-time:not(.work-pill-wake-probe)"), null, "not measured in jsdom: icon only");
  assert.equal(button.querySelector(".work-pill-wake-probe").getAttribute("data-wake"), "11:50 PM", "the hidden probe always holds the time");
  // Measured to fit: the time joins the pill after the icon.
  const rowEl = button.parentElement;
  Object.defineProperty(rowEl, "clientWidth", { configurable: true, value: 500 });
  for (const child of button.children) {
    if (child.classList.contains("work-pill-wake-probe")) Object.defineProperty(child, "offsetWidth", { configurable: true, value: 60 });
    else if (!child.classList.contains("work-ellipsis")) Object.defineProperty(child, "offsetWidth", { configurable: true, value: 20 });
  }
  act(() => { window.dispatchEvent(new Event("resize")); });
  assert.equal(button.querySelector(".work-pill-wake-time:not(.work-pill-wake-probe)").textContent, "11:50 PM");
  assert.equal(button.textContent, "2 working · 5 of 9 · 11:50 PM");
  // Narrower than the whole pill: the time goes, the icon never does.
  Object.defineProperty(rowEl, "clientWidth", { configurable: true, value: 100 });
  act(() => { window.dispatchEvent(new Event("resize")); });
  assert.equal(button.querySelector(".work-pill-wake-time:not(.work-pill-wake-probe)"), null);
  assert.ok(button.querySelector(".work-pill-wake-lead svg.lucide-alarm-clock"), "the icon is never cut or hidden");
  // Due: the same fit rule governs "Waking up…".
  view.rerender(React.createElement(ComposerPanels, {
    todoPhases: plan(4, 9), subagents: running, runActive: true, wakeups: [wakeup("w", at(30, 11, 0))],
  }));
  assert.equal(rowButton(view).title, "2 working · task 5 of 9 · Waking up…");
  assert.equal(rowButton(view).querySelector(".work-pill-wake-probe").getAttribute("data-wake"), "Waking up…");
  // Paused: the icon alone, dimmed, with the full sentence in the tooltip.
  view.rerender(React.createElement(ComposerPanels, {
    todoPhases: plan(4, 9), subagents: running, runActive: true, wakeups: [wakeup("w", dueAt)], wakeupsPaused: true,
  }));
  const paused = rowButton(view);
  assert.equal(paused.title, "2 working · task 5 of 9 · Wake-up paused, Agent tools are off");
  assert.ok(paused.querySelector(".work-pill-wake-lead.is-paused"));
  assert.equal(paused.querySelector(".work-pill-wake-probe"), null, "no short text when paused");
  assert.ok(paused.querySelector("svg.lucide-alarm-clock"));
});

test("the row's time carries the full date in its title and the button names the wake-up in full words", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: FIXED.getTime() });
  const dueAt = at(30, 23, 50);
  render(React.createElement(ComposerPanels, { todoPhases: plan(9, 9), subagents: [], wakeups: [wakeup("w", dueAt)] }));
  const button = screen.getByRole("button", { name: "9 of 9 tasks done · Wakes up at 11:50 PM" });
  const time = button.querySelector("[data-wakeup-time]");
  assert.ok(time);
  assert.equal(time.textContent, "11:50 PM");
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
