import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React, { act, useRef } from "react";
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react/pure.js");

const { ComposerModeStatus, GoalIconButton } = await import("./ChatInput-banners.tsx");
const { useSessionGoal } = await import("@/hooks/useSessionGoal");

const HIDE = { name: /^(Hide goal|chatInput\.hideGoal)$/ };
const SHOW = { name: /^(Show goal|chatInput\.showGoal)$/ };

afterEach(() => {
  cleanup();
  localStorage.clear();
});

/** The goal bar and its icon as ChatWindow wires them, fed like a live session. */
function mountGoal() {
  let state;
  function Harness() {
    const sessionIdRef = useRef("session");
    state = useSessionGoal(sessionIdRef);
    const controls = { goal: state.goal, collapsed: state.collapsed, busy: false, confirmingDrop: false, local: false, setCollapsed: state.setCollapsed, setConfirmingDrop() {}, run() {} };
    return React.createElement(React.Fragment, null,
      state.collapsed && React.createElement(GoalIconButton, { onClick: () => state.setCollapsed(false), style: {} }),
      React.createElement(ComposerModeStatus, { goalControls: controls }),
    );
  }
  const view = render(React.createElement(Harness));
  const setGoal = (id) => act(() => {
    const goal = { id, objective: `objective ${id}`, status: "active", tokensUsed: 0, timeUsedSeconds: 0 };
    state.update((goalView) => goalView.applyState(goalView.beginRead(), { running: true, state: { goal: { enabled: true, goal } } }));
  });
  return { setGoal, unmount: view.unmount };
}

test("× folds the goal bar into its icon, per goal, until the icon brings it back", () => {
  const first = mountGoal();
  first.setGoal("g1");
  fireEvent.click(screen.getByRole("button", HIDE));
  assert.equal(screen.queryByText("objective g1"), null);
  assert.ok(screen.getByRole("button", SHOW));

  // Another visit to the session keeps it folded.
  first.unmount();
  const second = mountGoal();
  second.setGoal("g1");
  assert.equal(screen.queryByText("objective g1"), null);
  fireEvent.click(screen.getByRole("button", SHOW));
  assert.ok(screen.getByText("objective g1"));

  // A new goal is shown even though the last one was folded.
  fireEvent.click(screen.getByRole("button", HIDE));
  second.setGoal("g2");
  assert.ok(screen.getByText("objective g2"));
  assert.equal(screen.queryByRole("button", SHOW), null);
});
