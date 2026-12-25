import assert from "node:assert/strict";
import test from "node:test";

const { GoalView, GoalRefusedError, createGoal, dropGoal, parseGoalCommand, pauseGoal, resumeGoal } = await import("./web-goal.ts");
const { goalContinuationSettled, readGoalContinuation, writeGoalContinuation } = await import("./web-goal-settings.ts");

const record = (id, extra = {}) => ({ id, objective: id, status: "active", tokensUsed: 0, timeUsedSeconds: 0, ...extra });
const running = (goal) => ({ running: true, state: { goal: goal ? { enabled: goal.status === "active", mode: "active", goal } : null } });

/** omp's goal mode behind the port: the goal it holds, and every turn that starts. */
function fakeOmp({ goal = null, continuation = false, busy = false } = {}) {
  const view = new GoalView();
  const log = [];
  let current = goal;
  let next = 0;
  const port = {
    async send(command) {
      log.push(command.op === "create" ? ["create", command.objective, command.token_budget].filter((part) => part !== undefined).join(" ") : command.op);
      const read = view.beginRead();
      if (command.op === "create") {
        assert.equal(current, null, "omp refuses a second goal");
        current = record(`new-${++next}`, { objective: command.objective });
        if (continuation && !busy) log.push("turn");
      } else if (command.op === "drop") current = null;
      else if (command.op === "pause") current = { ...current, status: "paused" };
      else if (command.op === "resume") {
        current = { ...current, status: "active" };
        if (continuation && !busy) log.push("turn");
      }
      return view.applyAnswer(read, current ? { enabled: current.status === "active", goal: current } : null);
    },
    lost: () => view.shown()?.lost ? view.shown() : null,
    forget: (id) => view.forget(id),
    assertSendable: async () => {},
    turnRunning: async () => busy,
    continuesByItself: async () => continuation,
    sendObjective: async (objective) => { log.push("turn", `prompt ${objective}`); },
    abort: async () => { log.push("abort"); },
  };
  const turns = () => log.filter((entry) => entry === "turn").length;
  return { view, port, log, turns };
}

/** A restarted omp: the file records the goal, the process holds none. */
function lostOmp(goal, options) {
  const omp = fakeOmp(options);
  omp.view.applyFile(goal);
  omp.view.applyState(omp.view.beginRead(), running(null));
  return omp;
}

test("/goal subcommands follow the terminal", () => {
  assert.deepEqual(parseGoalCommand(""), { action: "show" });
  assert.deepEqual(parseGoalCommand("Pause"), { action: "pause" });
  assert.deepEqual(parseGoalCommand("resume now"), { action: "resume" });
  assert.deepEqual(parseGoalCommand("drop"), { action: "drop" });
  assert.deepEqual(parseGoalCommand("budget 5000"), { action: "budget" });
  assert.deepEqual(parseGoalCommand("set pause the music"), { action: "create", objective: "pause the music" });
  assert.deepEqual(parseGoalCommand("set"), { action: "usage" });
  assert.deepEqual(parseGoalCommand("pauses must work\non phones"), { action: "create", objective: "pauses must work\non phones" });
});

test("a goal set while idle starts exactly one turn, whoever continues it", async () => {
  for (const continuation of [false, true]) {
    const omp = fakeOmp({ continuation });
    await createGoal(omp.port, "ship it");
    assert.equal(omp.turns(), 1, `continuation ${continuation}`);
    assert.equal(omp.log.includes("prompt ship it"), !continuation);
    assert.equal(omp.view.shown().objective, "ship it");
  }
  const midTurn = fakeOmp({ busy: true });
  await createGoal(midTurn.port, "ship it");
  assert.equal(midTurn.turns(), 0, "the running turn takes the goal");
});

test("a new objective replaces the goal, which no older read brings back", async () => {
  const omp = fakeOmp({ goal: record("old", { status: "paused" }) });
  await createGoal(omp.port, "new");
  assert.deepEqual(omp.log.filter((entry) => entry !== "turn" && !entry.startsWith("prompt")), ["get", "drop", "create new"]);
  omp.view.applyFile(record("old"));
  assert.equal(omp.view.shown().objective, "new");
  omp.view.applyState(omp.view.beginRead(), running(null));
  assert.equal(omp.view.shown(), null);
});

test("a goal that cannot get its turn is refused before omp changes", async () => {
  const refusal = (error) => error instanceof GoalRefusedError && error.reason === "shell";
  const refuse = async () => { throw new GoalRefusedError("shell"); };

  const replacing = fakeOmp({ goal: record("old") });
  replacing.port.assertSendable = refuse;
  await assert.rejects(createGoal(replacing.port, "new"), refusal);
  assert.deepEqual(replacing.log, [], "the open goal is not dropped either");

  const paused = fakeOmp({ goal: record("g", { status: "paused" }) });
  paused.port.assertSendable = refuse;
  await assert.rejects(resumeGoal(paused.port), refusal);
  assert.deepEqual(paused.log, ["get"]);

  const lost = lostOmp(record("g"));
  lost.port.assertSendable = refuse;
  await assert.rejects(resumeGoal(lost.port), refusal);
  assert.deepEqual(lost.log, ["get"]);
});

test("a turn that ends while the old goal is dropped still leaves one turn for the new one", async () => {
  const omp = fakeOmp({ goal: record("old") });
  omp.port.turnRunning = async () => !omp.log.includes("drop");
  await createGoal(omp.port, "new");
  assert.equal(omp.turns(), 1);
});

test("pause and resume act on omp's goal, resume starting one turn", async () => {
  const omp = fakeOmp({ goal: record("g") });
  await pauseGoal(omp.port);
  assert.equal(omp.view.shown().status, "paused");
  await assert.rejects(pauseGoal(omp.port), (error) => error instanceof GoalRefusedError && error.reason === "noActive");
  await resumeGoal(omp.port);
  assert.equal(omp.view.shown().status, "active");
  assert.equal(omp.turns(), 1);
  await dropGoal(omp.port);
  assert.equal(omp.view.shown(), null);
});

test("a goal omp lost in a restart shows paused, from the file", () => {
  const omp = lostOmp(record("g", { tokensUsed: 40 }));
  assert.deepEqual(omp.view.shown(), { ...record("g", { tokensUsed: 40 }), status: "paused", lost: true });
  omp.view.applyState(omp.view.beginRead(), running(record("g")));
  assert.equal(omp.view.shown().status, "active", "a live goal wins over the file");
});

test("resume sets a lost goal again with the budget left and starts one turn", async () => {
  for (const continuation of [false, true]) {
    const omp = lostOmp(record("g", { tokenBudget: 100, tokensUsed: 40 }), { continuation });
    await resumeGoal(omp.port);
    assert.ok(omp.log.includes("create g 60"), omp.log.join());
    assert.equal(omp.turns(), 1, `continuation ${continuation}`);
  }
  const spent = lostOmp(record("g", { tokenBudget: 40, tokensUsed: 40 }));
  await assert.rejects(resumeGoal(spent.port), (error) => error instanceof GoalRefusedError && error.reason === "budget");
});

test("ending a lost goal records its end without leaving a turn running", async () => {
  const quiet = lostOmp(record("g"));
  await dropGoal(quiet.port);
  assert.deepEqual(quiet.log, ["get", "create g", "abort", "drop"]);
  quiet.view.applyFile(record("g"));
  assert.equal(quiet.view.shown(), null, "a stale file read stays gone");

  const continuing = lostOmp(record("g"), { continuation: true });
  await dropGoal(continuing.port);
  assert.deepEqual(continuing.log, ["get", "create g", "turn", "abort", "drop"]);

  const midTurn = lostOmp(record("g"), { busy: true });
  await assert.rejects(dropGoal(midTurn.port), (error) => error instanceof GoalRefusedError && error.reason === "busy");
  assert.equal(midTurn.view.shown().lost, true);
});

test("an older poll never overwrites a newer event", () => {
  const view = new GoalView();
  const poll = view.beginRead();
  view.applyEvent({ goal: record("g", { status: "paused" }), state: { enabled: false, goal: record("g", { status: "paused" }) } });
  view.applyState(poll, running(record("g")));
  assert.equal(view.shown().status, "paused");
});

test("completion is reported once and stays gone", () => {
  const view = new GoalView();
  view.applyState(view.beginRead(), running(record("g")));
  const done = record("g", { status: "complete", tokensUsed: 900, timeUsedSeconds: 60 });
  const event = { goal: done, state: { enabled: false, mode: "exiting", goal: done } };
  assert.equal(view.applyEvent(event)?.tokensUsed, 900);
  assert.equal(view.applyEvent(event), undefined);
  view.applyFile(record("g"));
  view.applyState(view.beginRead(), { running: false });
  assert.equal(view.shown(), null);
});

test("an omp without goal mode shows no goal, a missing process shows the file's", () => {
  const view = new GoalView();
  view.applyFile(record("g"));
  view.applyState(view.beginRead(), { running: true, state: {} });
  assert.equal(view.shown(), null);
  view.applyState(view.beginRead(), { running: false });
  assert.equal(view.shown().status, "paused");
});

test("switch writes run one at a time, and goal actions wait until omp can have reloaded", async (t) => {
  await goalContinuationSettled();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const written = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (init?.method === "PUT") written.push(JSON.parse(init.body).settings.goal.continuationModes.includes("rpc"));
    return Response.json({ settings: {} });
  });
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };

  const writes = [writeGoalContinuation(true), writeGoalContinuation(false)];
  let settled = false;
  void goalContinuationSettled().then(() => { settled = true; });
  await flush();
  assert.deepEqual(written, [true], "the second write waits for omp to take the first");
  t.mock.timers.tick(1_200);
  await flush();
  await Promise.all(writes);
  assert.deepEqual(written, [true, false]);
  assert.equal(settled, false, "the file is written, but omp has not reloaded it yet");
  t.mock.timers.tick(1_200);
  await flush();
  assert.equal(settled, true);
});

test("the continuation switch adds and removes rpc, keeping the other modes", async (t) => {
  let modes;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (init?.method === "PUT") modes = JSON.parse(init.body).settings.goal.continuationModes;
    return Response.json({ settings: modes ? { goal: { continuationModes: modes } } : {} });
  });
  assert.equal(await readGoalContinuation(), false);
  await writeGoalContinuation(true);
  assert.deepEqual(modes, ["interactive", "rpc"]);
  assert.equal(await readGoalContinuation(), true);
  await writeGoalContinuation(false);
  assert.deepEqual(modes, ["interactive"]);
});
