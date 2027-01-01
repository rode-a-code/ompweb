import assert from "node:assert/strict";
import test from "node:test";

const { workSummary, hasWork, wakeupSummary, formatWakeupClock, formatWakeupWhen, wakeupCountdown, mergeWakeupAnswer, viewWakeups, pillShowsWakeTime } = await import("./work-summary.ts");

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

test("the pill shows its wake-up time only when the whole pill fits; a wider elapsed time drops the time, not the text", () => {
  const base = { available: 300, fixed: 170, text: 70 };
  assert.equal(pillShowsWakeTime({ ...base, time: 60 }), true, "170 + 70 + 60 = 300 fits exactly");
  assert.equal(pillShowsWakeTime({ ...base, time: 61 }), false, "one pixel over: icon only");
  assert.equal(pillShowsWakeTime({ available: 0, fixed: 0, text: 0, time: 0 }), false, "no measured width yet: icon only");
  assert.equal(pillShowsWakeTime({ available: 300, fixed: 170, text: 140, time: 20 }), false, "the time goes before the task text is cut");
  // The elapsed time sits in `fixed`: a digit more (9s -> 10s) can no longer fit, with the time still off the decision.
  const before = { available: 300, fixed: 170, text: 100, time: 30 };
  assert.equal(pillShowsWakeTime(before), true);
  assert.equal(pillShowsWakeTime({ ...before, fixed: before.fixed + 8 }), false, "the extra digit's width pushes the time out");
});

const wakeup = (id, dueAt, note = "") => ({ id, dueAt, createdAt: dueAt - 1000, note });

test("a pending wake-up alone is something to show, and the soonest is the next one", () => {
  const now = new Date(2026, 11, 30, 12, 0).getTime();
  const late = wakeup("late", now + 3_600_000, "Check the logs");
  const soon = wakeup("soon", now + 600_000, "First line\nsecond line");
  assert.equal(hasWork([], [], [late]), true);
  assert.equal(hasWork([{ name: "Empty", tasks: [] }], [], [late]), true);
  const summary = wakeupSummary([late, soon, wakeup("tie", soon.dueAt, "")]);
  assert.equal(summary.next?.id, "soon", "the soonest due time");
  assert.equal(summary.more, 2, "the rest are counted");
  assert.deepEqual(summary.wakeups.map((item) => item.id), ["soon", "tie", "late"]);
  assert.deepEqual([wakeupSummary([]).next, wakeupSummary([]).more], [null, 0]);
});

test("wake-up times read today, tomorrow, weekday, then day and month, with the locale's clock", () => {
  const now = new Date(2026, 11, 30, 12, 0).getTime();
  const at = (year, month, day, hour, minute) => new Date(year, month, day, hour, minute).getTime();
  assert.equal(formatWakeupClock(at(2026, 11, 30, 23, 50), "en"), "11:50 PM");
  assert.equal(formatWakeupClock(at(2026, 11, 30, 23, 50), "cs"), "23:50");
  assert.equal(formatWakeupWhen(at(2026, 11, 30, 23, 50), now, "en", "tomorrow"), "11:50 PM");
  assert.equal(formatWakeupWhen(at(2026, 11, 31, 7, 0), now, "en", "tomorrow"), "tomorrow 07:00 AM");
  assert.equal(formatWakeupWhen(at(2027, 0, 2, 7, 0), now, "en", "tomorrow"), "Sat 07:00 AM");
  assert.equal(formatWakeupWhen(at(2027, 0, 20, 7, 0), now, "en", "tomorrow"), "Jan 20 07:00 AM");
  assert.equal(formatWakeupWhen(at(2026, 11, 29, 19, 31), now, "en", ""), "Dec 29 07:31 PM", "a wake-up set on an earlier day names it");
});

test("the countdown is whole minutes until due, then due", () => {
  const now = new Date(2026, 11, 30, 12, 0).getTime();
  assert.deepEqual(wakeupCountdown(now + (4 * 60 + 19) * 60_000, now), { days: 0, hours: 4, minutes: 19, due: false });
  const long = wakeupCountdown(now + (2 * 1_440 + 3 * 60 + 5) * 60_000, now);
  assert.deepEqual(long, { days: 2, hours: 3, minutes: 5, due: false });
  assert.equal(wakeupCountdown(now, now).due, true);
  assert.equal(wakeupCountdown(now - 1, now).due, true);
});

test("an answer drops a cancelled wake-up at once and a stale list cannot bring it back", () => {
  const a = wakeup("a", 2_000, "a");
  const b = wakeup("b", 3_000, "b");
  const c = wakeup("c", 4_000, "c");
  const key = "local:s";
  const override = mergeWakeupAnswer(null, key, [a, b], [b]);
  assert.deepEqual(override.retired, ["a"]);
  assert.deepEqual(viewWakeups([a, b], override, key), { wakeups: [b], settled: false }, "the stale list still names a; the answer wins");
  assert.deepEqual(viewWakeups([b], override, key), { wakeups: [b], settled: true }, "the fresh list matches the answer");
  assert.deepEqual(viewWakeups([b, c], override, key), { wakeups: [b, c], settled: true }, "a newer list may add another wake-up");
  assert.deepEqual(viewWakeups(null, override, key), { wakeups: [b], settled: false }, "no row yet keeps the answer");
  assert.deepEqual(viewWakeups([b], override, "local:other"), { wakeups: [b], settled: true }, "another session settles the old override");
  const second = mergeWakeupAnswer(override, key, [b], []);
  assert.deepEqual(second.retired, ["a", "b"], "retired ids accumulate until the list catches up");
});
