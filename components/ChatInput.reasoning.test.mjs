import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test from "node:test";
import React from "react";
const { cleanup, fireEvent, render } = await import("@testing-library/react/pure.js");
const { ChatInput } = await import("./ChatInput.tsx");

window.matchMedia = globalThis.matchMedia;

for (const [configuredThinkingLevel, observedThinkingLevel, label] of [
  ["auto", "low", "Auto (this turn: low)"],
  ["auto", undefined, "Auto"],
  ["low", "low", "Fixed: low"],
  [undefined, "low", "Level: low"],
  [undefined, undefined, "Thinking level"],
]) {
  test(`reasoning picker: ${label}`, (t) => {
    t.after(cleanup);
    const changes = [];
    const view = render(React.createElement(ChatInput, {
      onSend() {}, isStreaming: false, configuredThinkingLevel, observedThinkingLevel,
      onThinkingLevelChange: level => changes.push(level),
    }));
    const trigger = view.container.querySelector(".composer-thinking-control > button");
    if (!configuredThinkingLevel && !observedThinkingLevel) {
      assert.ok(trigger.querySelector('.composer-thinking-glyph[aria-hidden="true"] svg'), "compact picker needs a neutral glyph");
    }
    assert.equal(trigger.textContent, label);
    assert.ok(trigger.getAttribute("aria-label").endsWith(label));
    fireEvent.click(trigger);
    assert.deepEqual(view.queryAllByRole("menuitemradio", { checked: true }).map(row => row.textContent),
      configuredThinkingLevel ? [configuredThinkingLevel === "auto" ? "Auto" : configuredThinkingLevel] : []);
    fireEvent.click(view.getByRole("menuitemradio", { name: "low" }));
    assert.deepEqual(changes, configuredThinkingLevel === "low" ? [] : ["low"]);
  });
}

test("reasoning picker cannot submit while thinkingLevelDisabled", (t) => {
  t.after(cleanup);
  const view = render(React.createElement(ChatInput, { onSend() {}, onThinkingLevelChange() {}, thinkingLevelDisabled: true }));
  assert.equal(view.container.querySelector(".composer-thinking-control > button").disabled, true);
});

test("reasoning can change during a run and says when it applies", (t) => {
  t.after(cleanup);
  const changes = [];
  const props = { onSend() {}, configuredThinkingLevel: "low", onThinkingLevelChange: level => changes.push(level) };
  const view = render(React.createElement(ChatInput, { ...props, isStreaming: false }));
  fireEvent.click(view.container.querySelector(".composer-thinking-control > button"));
  assert.ok(view.getByText("Applies to next prompt"));
  view.rerender(React.createElement(ChatInput, { ...props, isStreaming: true }));
  assert.ok(view.getByText("Applies from next step"), "a run that starts leaves the open picker usable");
  fireEvent.click(view.getByRole("menuitemradio", { name: "high" }));
  assert.deepEqual(changes, ["high"]);
});

test("Shift+Tab cycles the selector's thinking levels and wraps, even during a run", (t) => {
  t.after(cleanup);
  const changes = [];
  for (const [from, to] of [["low", "high"], ["high", "auto"], ["auto", "off"], ["off", "low"]]) {
    const view = render(React.createElement(ChatInput, {
      onSend() {},
      isStreaming: true,
      configuredThinkingLevel: from,
      availableThinkingLevels: ["off", "low", "high"],
      onThinkingLevelChange: (level) => changes.push(level),
    }));
    const textarea = view.container.querySelector("textarea");
    fireEvent.keyDown(textarea, { key: "Tab", shiftKey: true });
    assert.equal(changes.at(-1), to, `${from} -> ${to}`);
    const announced = view.container.querySelector("[data-thinking-announcement]").textContent;
    assert.match(announced, /^Thinking level: /);
    assert.ok(announced.toLowerCase().includes(to.toLowerCase()), `${announced} names ${to}`);
    view.unmount();
  }
  assert.deepEqual(changes, ["high", "auto", "off", "low"], "wraps round");
});

test("Shift+Tab steps from the level on screen while earlier picks are still on their way", (t) => {
  t.after(cleanup);
  const changes = [];
  const props = { onSend() {}, availableThinkingLevels: ["off", "low", "high"], onThinkingLevelChange: level => changes.push(level) };
  const view = render(React.createElement(ChatInput, { ...props, configuredThinkingLevel: "low" }));
  const textarea = view.container.querySelector("textarea");
  const trigger = view.container.querySelector(".composer-thinking-control > button");
  fireEvent.click(trigger);
  // The hook shows each pick at once; nothing disables the control in between.
  for (const shown of ["low", "high", "auto"]) {
    view.rerender(React.createElement(ChatInput, { ...props, configuredThinkingLevel: shown }));
    assert.equal(trigger.disabled, false, `${shown}: the selector stays enabled`);
    assert.ok(view.container.querySelector('[role="menu"]'), `${shown}: the open picker stays open`);
    const notPrevented = fireEvent.keyDown(textarea, { key: "Tab", shiftKey: true });
    assert.equal(notPrevented, false, "focus does not escape");
  }
  assert.deepEqual(changes, ["high", "auto", "off"]);
});

test("Shift+Tab stays in the composer and sends nothing while an earlier branch disables the selector", (t) => {
  t.after(cleanup);
  const changes = [];
  const view = render(React.createElement(ChatInput, {
    onSend() {},
    configuredThinkingLevel: "low",
    thinkingLevelDisabled: true,
    availableThinkingLevels: ["off", "low", "high"],
    onThinkingLevelChange: (level) => changes.push(level),
  }));
  const notPrevented = fireEvent.keyDown(view.container.querySelector("textarea"), { key: "Tab", shiftKey: true });
  assert.equal(notPrevented, false, "focus does not escape while the selector is disabled");
  assert.deepEqual(changes, []);
});

test("Shift+Tab leaves focus movement alone while a composer menu is open", (t) => {
  t.after(cleanup);
  const originalScrollIntoView = window.HTMLElement.prototype.scrollIntoView;
  window.HTMLElement.prototype.scrollIntoView = () => {};
  t.after(() => {
    if (originalScrollIntoView) window.HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    else delete window.HTMLElement.prototype.scrollIntoView;
  });
  const changes = [];
  const view = render(React.createElement(ChatInput, {
    onSend() {},
    configuredThinkingLevel: "low",
    availableThinkingLevels: ["off", "low", "high"],
    onThinkingLevelChange: (level) => changes.push(level),
  }));
  const textarea = view.container.querySelector("textarea");
  fireEvent.change(textarea, { target: { value: "/", selectionStart: 1, selectionEnd: 1 } });
  assert.ok(view.container.querySelector('[role="listbox"]'), "the slash menu is open");
  const notPrevented = fireEvent.keyDown(textarea, { key: "Tab", shiftKey: true });
  assert.equal(notPrevented, true, "the browser keeps moving focus");
  assert.deepEqual(changes, []);
});

for (const [mode, observed, useDraftThinkingDefault, label, selected] of [
  ["medium", "low", false, "Fixed: medium", "medium → low"],
  ["auto", "low", false, "Auto (this turn: low)", "Auto"],
  [undefined, "low", false, "Level: low", undefined],
  ["auto", undefined, true, "Use omp default", "Use omp default"],
]) {
  test(`model mapping and draft semantics: ${label}`, (t) => {
    t.after(cleanup);
    const view = render(React.createElement(ChatInput, {
      onSend() {}, onThinkingLevelChange() {}, configuredThinkingLevel: mode, observedThinkingLevel: observed,
      useDraftThinkingDefault, thinkingLevelMap: { medium: "low", low: "minimal" },
    }));
    const trigger = view.container.querySelector(".composer-thinking-control > button");
    assert.equal(trigger.textContent, label);
    fireEvent.click(trigger);
    assert.deepEqual(view.queryAllByRole("menuitemradio", { checked: true }).map(row => row.textContent), selected ? [selected] : []);
  });
}
