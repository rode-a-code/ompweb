import assert from "node:assert/strict";
import test from "node:test";
import { formatGoalElapsed, readSessionGoal } from "./web-mode-state.ts";

test("only an open goal record counts, and goal mode off reads as paused", () => {
  const record = { id: "g", objective: "Ship it", status: "active", tokensUsed: 5, timeUsedSeconds: 2 };
  assert.equal(readSessionGoal(record, false).status, "paused");
  assert.equal(readSessionGoal({ ...record, status: "budget-limited" }, false).status, "budget-limited");
  for (const status of ["complete", "dropped"]) assert.equal(readSessionGoal({ ...record, status }, true), null, status);
  // The shape an older host's session read returns for a goal set as a message.
  assert.equal(readSessionGoal({ objective: "Ship it", startedAt: 1 }, true), null);
});

test("goal elapsed formatter is stable at minute and hour boundaries", () => {
  assert.equal(formatGoalElapsed(-1), "0m");
  assert.equal(formatGoalElapsed(59_999), "0m");
  assert.equal(formatGoalElapsed(60_000), "1m");
  assert.equal(formatGoalElapsed(3_660_000), "1h 1m");
});
