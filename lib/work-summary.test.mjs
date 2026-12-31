import assert from "node:assert/strict";
import test from "node:test";

const { workSummary, hasWork } = await import("./work-summary.ts");

const task = (content, status) => ({ content, status });
const plan = (...statuses) => [{ name: "Build", tasks: statuses.map((status, index) => task(`task ${index}`, status)) }];
const child = (id, status = "started", extra = {}) => ({ id, agent: "scout", status, index: 0, source: "live", ...extra });

test("tasks are flattened across phases and counted by status", () => {
  const phases = [
    { name: "One", tasks: [task("a", "completed"), task("b", "abandoned")] },
    { name: "Two", tasks: [] },
    { name: "Three", tasks: [task("c", "in_progress"), task("d", "pending"), task("e", "blocked")] },
  ];
  const summary = workSummary(phases, [], false);
  assert.deepEqual(summary.tasks.map((item) => item.content), ["a", "b", "c", "d", "e"], "order kept, the empty phase skipped");
  assert.equal(summary.total, 5);
  assert.equal(summary.done, 1, "only completed tasks are done");
  assert.equal(summary.settled, 2, "abandoned tasks are settled too");
  assert.equal(summary.current?.content, "c", "the first task in progress");
  assert.equal(summary.position, 3, "one past the settled tasks");
  assert.equal(summary.working, false, "no run, no subagent");
});

test("an abandoned plan counts where it stopped, and never past its end", () => {
  const allSettled = workSummary(plan("completed", "abandoned"), [], false);
  assert.equal(allSettled.done, 1);
  assert.equal(allSettled.position, 2, "never past the last task");
  assert.equal(allSettled.current, null);
  const noneSettled = workSummary(plan("pending", "pending"), [], false);
  assert.equal(noneSettled.position, 1);
  assert.equal(noneSettled.settled, 0);
});

test("the run on a task counts as working, a finished plan under way does not", () => {
  assert.equal(workSummary(plan("completed", "in_progress", "pending"), [], true).working, true);
  assert.equal(workSummary(plan("completed", "pending"), [], true).working, false, "a run without a task in progress");
  assert.equal(workSummary(plan("completed", "in_progress"), [], false).working, false, "a task in progress without a run is not under way");
  assert.equal(workSummary([], [], true).working, false);
});

test("running, finished and failed entries: a saved one still runs, a history entry left started never does", () => {
  const roster = [
    child("busy"),
    child("copy", "started", { saved: true }),
    child("done", "completed"),
    child("broke", "failed"),
    child("stopped", "aborted"),
    child("old", "started", { source: "history" }),
  ];
  const summary = workSummary([], roster, false);
  assert.deepEqual(summary.running.map((subagent) => subagent.id), ["busy", "copy"]);
  assert.deepEqual(summary.finished.map((subagent) => subagent.id), ["done", "broke", "stopped", "old"], "everything that is not running, whatever its status says");
  assert.deepEqual(summary.failed.map((subagent) => subagent.id), ["broke"]);
  assert.equal(summary.working, true);
  // Only such entries: nothing is under way.
  const quiet = workSummary([], [child("done", "completed"), child("broke", "failed"), child("stopped", "aborted"), child("old", "started", { source: "history" })], false);
  assert.equal(quiet.running.length, 0);
  assert.equal(quiet.working, false);
  assert.equal(quiet.finished.length, 4);
  assert.equal(quiet.failed.length, 1);
});

test("nothing to show without a task or a subagent; an empty phase alone is not a task", () => {
  assert.equal(hasWork([], []), false);
  assert.equal(hasWork([{ name: "Empty", tasks: [] }], []), false);
  assert.equal(hasWork(plan("pending"), []), true);
  assert.equal(hasWork([], [child("done", "completed")]), true);
  const summary = workSummary([{ name: "Empty", tasks: [] }], [], false);
  assert.deepEqual([summary.total, summary.done, summary.position, summary.current], [0, 0, 0, null]);
});
