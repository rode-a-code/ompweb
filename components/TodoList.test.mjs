import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
const { render, screen, within } = await import("@testing-library/react/pure.js");

const { TodoRows } = await import("./TodoList.tsx");

test("one row per task, in the order given, named by its status", () => {
  const phases = [{
    id: "phase-1",
    name: "Implementation",
    tasks: [
      { id: "task-1", content: "Trace todo state", status: "completed" },
      { id: "task-2", content: "Render task list", status: "in_progress" },
      { id: "task-3", content: "Verify in browser", status: "blocked", blocker: "Server unavailable" },
      { id: "task-4", content: "Skip this", status: "abandoned" },
    ],
  }];
  const { container } = render(React.createElement(TodoRows, { phases }));
  const rows = [...container.querySelectorAll(".work-task")];
  assert.deepEqual(rows.map((row) => row.textContent), [
    "Trace todo state",
    "Render task list",
    "Verify in browserBlocked: Server unavailable",
    "Skip this",
  ]);
  assert.deepEqual(rows.map((row) => row.getAttribute("aria-label")), [
    "Completed: Trace todo state",
    "In progress: Render task list",
    "Blocked: Verify in browser",
    "Abandoned: Skip this",
  ]);
  // Completed and abandoned tasks are struck through; the others are not.
  assert.deepEqual(rows.filter((row) => row.querySelector(".work-task-done")).map((row) => row.textContent), ["Trace todo state", "Skip this"]);
  assert.equal(within(rows[2]).getByText("Blocked: Server unavailable").className, "work-task-blocker", "a blocker is its own line under the text");
  // One phase: no phase name.
  assert.equal(screen.queryByText("Implementation"), null);
});

test("phase names show only with more than one phase, each above its own rows", () => {
  const phases = [
    { id: "a", name: "First", tasks: [{ content: "one", status: "pending" }] },
    { id: "b", name: "Second", tasks: [{ content: "two", status: "completed" }, { content: "three", status: "pending" }] },
  ];
  const { container } = render(React.createElement(TodoRows, { phases }));
  const groups = [...container.querySelectorAll(".work-task-phase")];
  assert.deepEqual(groups.map((group) => group.querySelector(".work-task-phase-name")?.textContent), ["First", "Second"]);
  assert.deepEqual(groups.map((group) => [...group.querySelectorAll(".work-task")].map((row) => row.textContent)), [["one"], ["two", "three"]]);
});

test("renders nothing without tasks", () => {
  const { container } = render(React.createElement(TodoRows, { phases: [] }));
  assert.equal(container.innerHTML, "");
  const empty = render(React.createElement(TodoRows, { phases: [{ name: "Empty", tasks: [] }] }));
  assert.equal(empty.container.innerHTML, "");
});
