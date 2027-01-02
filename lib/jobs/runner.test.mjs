import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dir = mkdtempSync(join(tmpdir(), "omp-jobs-runner-"));
const previousDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = dir;

const store = await import("./store.ts");
const { ABORT_QUIET_MS, LEASE_TICK_MS, QUIET_MS, decideRun, entryIdOf, jobMessage, jobOrigin, sessionNameFor, startJobs, stopJobs, tickJobs, transcriptFacts, zonedIso } = await import("./runner.ts");
const { parseMessageOrigin, splitOriginHeader } = await import("../message-origin.ts");
const { subscribeRunningSessions } = await import("../rpc-manager.ts");

const MINUTE = 60_000;
const SECOND = 1000;
const T0 = Date.UTC(2026, 11, 31, 14, 0, 0);
const iso = (at) => new Date(at).toISOString();
const INPUT = {
  name: "Morning brief", prompt: "Summarize the inbox.", schedule: { kind: "every", minutes: 30 }, timeZone: "UTC", where: "new",
  hostId: "local", cwd: "/work", tells: "always", catchUp: false, maxMinutes: 30, maxCost: 2,
};

/** Lets the runner's lazy imports (rpc-manager) and the notifies they fire land. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Collects console.warn lines for the rest of the test. */
function captureWarnings(t) {
  const warned = [];
  const warn = console.warn;
  console.warn = (line) => warned.push(String(line));
  t.after(() => { console.warn = warn; });
  return warned;
}

/** A session as the runner's fakes see it: its transcript, its child, its cost. */
class FakeSession {
  constructor(id) {
    this.id = id;
    this.messages = [];
    this.child = "live";
    this.settled = true;
    this.awaiting = false;
    this.gone = false;
    this.cost = 0;
    /** omp writes a session's file with the first message it saves: until then the transcript does not exist. */
    this.saved = false;
    /** The run's prompt as omp holds it before that. */
    this.pending = null;
  }
  save() {
    if (this.pending) {
      this.messages.push(this.pending);
      this.pending = null;
    }
    this.saved = true;
    return this;
  }
  prompt(text, extra = {}) {
    this.save();
    this.messages.push({ role: "user", content: text, timestamp: 0, ...extra });
    return this;
  }
  answer(text, extra = {}) {
    this.save();
    this.messages.push({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", ...extra });
    return this;
  }
  view(runId) {
    const child = this.child === "none" ? { kind: "none" } : this.child === "unknown" ? { kind: "unknown" } : { kind: "live", settled: this.settled, awaitingInput: this.awaiting };
    const transcript = this.gone ? "gone" : !this.saved && this.messages.length === 0 ? (this.child === "none" ? "gone" : "noFile") : transcriptFacts(this.messages, runId);
    return { child, transcript };
  }
}

/** The session side, scripted by the test: hosts, readiness, the outbox's entries, what each session looks like. */
function fakeSessions(now) {
  const s = {
    hosts: new Map(), ready: new Map(), sessions: new Map(), entries: new Map(),
    started: [], ended: [], configured: [], sent: [], aborted: [], removed: [], marked: [], published: [], looks: [], killed: [], quietChecks: [],
    startError: null, configureError: null, sendError: null, sendOutcome: "ok", removeOutcome: "removed", notifier: true,
    deliver: true, onSend: null, lookError: null, abortError: null, killError: null, quietAfterAbort: true,
  };
  s.session = (id) => {
    if (!s.sessions.has(id)) s.sessions.set(id, new FakeSession(id));
    return s.sessions.get(id);
  };
  const api = {
    hostState: async (hostId) => s.hosts.get(hostId) ?? "online",
    sessionState: async (sessionId) => s.ready.get(sessionId) ?? "ready",
    startSession: async (job, name) => {
      if (s.startError) return { ok: false, error: s.startError };
      const sessionId = `s${s.started.length + 1}`;
      s.started.push({ job, name, sessionId });
      s.session(sessionId);
      return { ok: true, sessionId };
    },
    endSession: async (sessionId) => { s.ended.push(sessionId); },
    configure: async (sessionId, job) => {
      s.configured.push({ sessionId, model: job.model, thinkingLevel: job.thinkingLevel });
      if (s.configureError) throw new Error(s.configureError);
    },
    readCost: async (sessionId) => s.session(sessionId).cost,
    send: async (runId, sessionId, message, origin) => {
      s.sent.push({ runId, sessionId, message, origin });
      if (s.sendError) throw new Error(s.sendError);
      const outcome = typeof s.sendOutcome === "function" ? await s.sendOutcome(runId, sessionId) : s.sendOutcome;
      if (outcome === "ok" && s.deliver) {
        // omp's own receipt settled the entry; the session has the prompt in memory, its file comes with the first answer.
        s.entries.set(entryIdOf(runId), { state: "delivered", error: null, mayHaveBeenSent: false, settlement: "native" });
        const session = s.session(sessionId);
        session.pending = { role: "user", content: message, clientMessageId: entryIdOf(runId), timestamp: now() };
        session.settled = false;
      }
      if (s.onSend) await s.onSend(runId, sessionId, message);
      return outcome;
    },
    entryState: async (entryId) => s.entries.get(entryId) ?? null,
    look: async (sessionId, runId, needTranscript) => {
      s.looks.push({ sessionId, runId, needTranscript });
      if (s.lookError) throw new Error(s.lookError);
      const seen = s.session(sessionId).view(runId);
      // As the real one: the transcript of a session that simply works is not read unless it is asked for.
      return !needTranscript && seen.child.kind === "live" && !seen.child.settled && !seen.child.awaitingInput ? { ...seen, transcript: null } : seen;
    },
    abort: async (sessionId) => {
      s.aborted.push(sessionId);
      if (s.abortError) throw new Error(s.abortError);
    },
    quietAfterAbort: async (sessionId, waitMs) => {
      s.quietChecks.push({ sessionId, waitMs });
      return s.quietAfterAbort;
    },
    kill: async (sessionId) => {
      s.killed.push(sessionId);
      if (s.killError) throw new Error(s.killError);
    },
    outboxRemove: async (sessionId, entryId) => {
      s.removed.push({ sessionId, entryId });
      const outcome = typeof s.removeOutcome === "function" ? s.removeOutcome(sessionId, entryId) : s.removeOutcome;
      if (outcome === "removed") s.entries.delete(entryId);
      return outcome;
    },
    markWorker: (sessionId) => { s.marked.push(sessionId); },
    publish: (event) => { s.published.push(event); },
    isNotifier: () => s.notifier,
  };
  return { s, api };
}

/** A fresh store and a runner whose clock, sessions and timers the test steers. */
function harness(t) {
  stopJobs();
  store.closeJobStore();
  rmSync(join(dir, "omp-web"), { recursive: true, force: true });
  const world = { now: T0, timers: [], notified: [] };
  const fake = fakeSessions(() => world.now);
  Object.assign(world, fake);
  startJobs({
    now: () => world.now,
    schedule: (fn, ms) => {
      const timer = { fn, ms, live: true };
      world.timers.push(timer);
      return () => { timer.live = false; };
    },
    sessions: fake.api,
  });
  t.after(stopJobs);
  t.after(subscribeRunningSessions((update) => world.notified.push(update)));
  return world;
}

const armed = (world) => world.timers.filter((timer) => timer.live).at(-1);
/** Fires the armed timer and waits for the pass it starts. */
const fire = async (world) => {
  const timer = armed(world);
  assert.ok(timer, "a timer is armed");
  timer.fn();
  await tickJobs();
};
/** The session-move listeners, as rpc-manager calls them once a move is confirmed. */
const move = (from, to) => {
  for (const listener of globalThis.__ompSessionMoveListeners ?? []) listener(from, to);
};
/** Writes a run row as the server that held it would have, through the store's own connection. */
const rawRun = (id, sql, ...args) => store.storeVersion().db.prepare(`UPDATE job_runs SET ${sql} WHERE id = ?`).run(...args, id);
const addJob = (extra = {}, at = T0) => store.createJob({ ...INPUT, ...extra }, at).job;
const active = (job) => store.activeRun(job.id);
const results = (job) => store.listRuns(job.id).map((run) => [run.state, run.result]);
/** A run another server admitted at the slot, which stopped looking: its lease is free now. */
function abandoned(job, { session = null, prompt = null } = {}) {
  const { run, lease } = store.admitRun(job.id, job.nextAt, false, job.nextAt);
  assert.ok(lease);
  if (session !== null) store.recordRunSession(run.id, lease, session, 0, job.nextAt);
  rawRun(run.id, "lease_at = ?", job.nextAt - store.LEASE_MS - 1);
  return { run, entryId: entryIdOf(run.id), prompt: prompt === null ? null : { clientMessageId: entryIdOf(run.id), text: prompt, timestamp: job.nextAt } };
}

test.after(() => {
  stopJobs();
  store.closeJobStore();
  if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousDir;
  rmSync(dir, { recursive: true, force: true });
});

test("a due slot runs on time: a new session, named, configured and prompted once, marked as a worker, ended by its result line", async (t) => {
  const world = harness(t);
  const { s } = world;
  const job = addJob({ model: { provider: "anthropic", modelId: "claude" }, thinkingLevel: "high" });
  const slot = job.nextAt;
  assert.equal(armed(world).ms, 60_000, "the ceiling covers the slot");
  world.now = slot;
  await fire(world);
  assert.deepEqual(s.started.map(({ name }) => name), ["Morning brief · 2026-12-31"]);
  const [{ sessionId }] = s.started;
  assert.deepEqual(s.configured, [{ sessionId, model: { provider: "anthropic", modelId: "claude" }, thinkingLevel: "high" }], "model and thinking level before the prompt");
  assert.deepEqual(s.marked, [sessionId], "the session sits among the workers");
  assert.equal(s.sent.length, 1);
  const [{ message, origin, runId }] = s.sent;
  const row = store.getRun(runId);
  assert.equal(message, jobMessage(job, row));
  assert.match(message, /^\[Scheduled job "Morning brief", due 2026-12-31T14:30:00\+00:00\. Sent by omp-web, not typed by the user\. Nobody is watching[^\]]*\]\n\nSummarize the inbox\.$/);
  assert.deepEqual(splitOriginHeader(message)?.body, "Summarize the inbox.");
  assert.deepEqual(parseMessageOrigin(JSON.parse(JSON.stringify(origin))), { v: 1, kind: "job", sentAt: iso(slot), job: { id: job.id, runId, name: "Morning brief", dueAt: iso(slot) } });
  const run = active(job);
  assert.ok(run);
  assert.equal(run.state, "running", "the prompt in the transcript makes the run running");
  assert.equal(run.begun, true);
  assert.equal(row.cost_before, 0, "a new session's cost before is 0");
  assert.equal(row.session_id, sessionId, "the session is on the row before anything is sent");
  assert.equal(armed(world).ms, 15_000, "a held run is looked at every 15 s");
  // The session answers.
  s.session(sessionId).answer("All quiet.\nResult: Nothing new.").settled = true;
  s.session(sessionId).cost = 0.42;
  world.now += 15 * SECOND;
  await fire(world);
  const ended = store.lastRun(job.id);
  assert.equal(ended.state, "worked");
  assert.equal(ended.result, "Nothing new.");
  assert.equal(ended.cost, 0.42, "the session's cost is stored with the end");
  assert.equal(ended.endedAt, world.now);
  assert.equal(store.getRun(ended.id).answer, "All quiet.\nResult: Nothing new.");
  assert.equal(active(job), undefined);
  assert.deepEqual(s.published, [{ type: "job", sessionId, sessionName: null, detail: "Nothing new.", job: { id: job.id, name: "Morning brief", failed: false, hostId: "local", cwd: "/work" } }]);
  assert.equal(store.getJob(job.id).nextAt, slot + 30 * MINUTE);
  assert.equal(armed(world).ms, 60_000, "nothing held: back to the ceiling");
  assert.ok(world.notified.some((update) => update.refreshSessionList), "this server's pages refresh");
});

test("late without catch-up is skipped once, however many slots were missed; with it the run goes out late, once", async (t) => {
  const world = harness(t);
  const { s } = world;
  const skip = addJob({ name: "skip", schedule: { kind: "every", minutes: 5 } });
  const catchUp = addJob({ name: "catch up", catchUp: true, schedule: { kind: "every", minutes: 5 } });
  world.now = skip.nextAt + 7 * MINUTE;
  await tickJobs();
  assert.deepEqual(results(skip), [["skipped", "ompweb was off"]], "one skipped run for two missed slots");
  assert.equal(store.listRuns(skip.id)[0].late, true);
  assert.equal(store.getJob(skip.id).nextAt, T0 + 15 * MINUTE, "the first slot after now");
  const run = active(catchUp);
  assert.ok(run);
  assert.equal(run.late, true);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].origin.job.late, true);
  assert.match(s.sent[0].message, /due 2026-12-31T14:05:00\+00:00\. Sent by omp-web/);
  assert.equal(store.getJob(catchUp.id).nextAt, T0 + 15 * MINUTE);
  assert.equal(armed(world).ms, 15_000);
});

test("an offline computer admits nothing until it is back; a removed computer's slot is skipped", async (t) => {
  const world = harness(t);
  const { s } = world;
  const job = addJob();
  s.hosts.set("local", "offline");
  world.now = job.nextAt;
  await tickJobs();
  assert.equal(active(job), undefined, "the slot stays due");
  assert.equal(store.getJob(job.id).nextAt, job.nextAt);
  assert.equal(armed(world).ms, 30_000, "asked again soon");
  s.hosts.set("local", "online");
  world.now += 30 * SECOND;
  await fire(world);
  const run = active(job);
  assert.ok(run, "admitted once the computer is back, on time");
  assert.equal(run.late, false);
  const elsewhere = addJob({ name: "elsewhere", hostId: "box" }, world.now);
  s.hosts.set("box", "gone");
  world.now = elsewhere.nextAt;
  await tickJobs();
  assert.deepEqual(results(elsewhere), [["skipped", "Its computer is no longer linked"]]);
  assert.equal(store.getJob(elsewhere.id).nextAt, world.now + 30 * MINUTE, "the job goes on to its next slot");
});

test("a slot due while the run still goes is skipped; a busy own session waits, and the next slot ends the wait", async (t) => {
  const world = harness(t);
  const { s } = world;
  const job = addJob({ maxMinutes: null });
  world.now = job.nextAt;
  await tickJobs();
  world.now = job.nextAt + 30 * MINUTE;
  await tickJobs();
  assert.deepEqual(store.listRuns(job.id).map((entry) => [entry.slotAt, entry.state, entry.result]), [
    [job.nextAt + 30 * MINUTE, "skipped", "The run before it was still going"],
    [job.nextAt, "running", null],
  ], "the first run goes on");
  assert.equal(s.sent.length, 1);
  // The job's own session is busy.
  const own = addJob({ name: "own", where: "same" }, world.now);
  store.setJobSession(own.id, "own");
  s.session("own");
  s.ready.set("own", "busy");
  world.now = own.nextAt;
  await tickJobs();
  const waiting = active(own);
  assert.ok(waiting);
  assert.equal(waiting.state, "starting");
  assert.equal(waiting.waiting, true);
  assert.equal(waiting.sessionId, null);
  assert.equal(s.sent.length, 1, "nothing is queued into the busy session");
  s.ready.set("own", "ready");
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[1].sessionId, "own");
  assert.deepEqual(s.started.map(({ name }) => name), ["Morning brief · 2026-12-31"], "the job's own session is used, not a new one");
  const going = active(own);
  assert.equal(going.waiting, false);
  assert.equal(going.sessionId, "own");
  // Still busy at the next slot: the waiting run ends, and the slot's run waits in turn.
  const later = addJob({ name: "later", where: "same" }, world.now);
  store.setJobSession(later.id, "own2");
  s.session("own2");
  s.ready.set("own2", "busy");
  world.now = later.nextAt;
  await tickJobs();
  const first = active(later);
  assert.ok(first);
  assert.equal(first.waiting, true);
  world.now = later.nextAt + 30 * MINUTE;
  await tickJobs();
  const runs = store.listRuns(later.id);
  assert.deepEqual([runs[1].result, runs[0].state, runs[0].waiting], ["Its session was busy", "starting", true]);
  assert.equal(runs[1].id, first.id);
  assert.equal(active(later).id, runs[0].id, "the new run is the active one");
  assert.ok(s.published.some((event) => event.detail === "Its session was busy"));
  assert.equal(s.published.find((event) => event.detail === "Its session was busy").sessionId, "own2", "told as the job's own session's, which the lock may hide");
});

test("limits: minutes and cost abort the session and fail the run; the clock stands still while the session waits for the user", async (t) => {
  const world = harness(t);
  const { s } = world;
  const job = addJob({ maxMinutes: 10, maxCost: 1 });
  world.now = job.nextAt;
  await tickJobs();
  const run = active(job);
  const session = s.session("s1");
  session.awaiting = true;
  world.now += 15 * SECOND;
  await fire(world);
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(store.getRun(run.id).waited_ms, 30_000, "two looks' worth of waiting");
  assert.equal(active(job).waiting, true);
  session.awaiting = false;
  // Ten active minutes, looked at throughout (time without a look is not working time): the clock stood still for the thirty seconds it waited.
  for (let at = job.nextAt + 60 * SECOND; at <= job.nextAt + 10 * MINUTE + 29 * SECOND; at += 30 * SECOND) {
    world.now = at;
    await tickJobs();
  }
  assert.equal(active(job).id, run.id, "not over yet");
  world.now = job.nextAt + 10 * MINUTE + 31 * SECOND;
  await tickJobs();
  assert.deepEqual(s.aborted, ["s1"]);
  assert.deepEqual(results(job), [["failed", "Stopped after 10 min"]]);
  // Cost, from the session's total before the prompt.
  const costly = addJob({ name: "costly", maxCost: 1, where: "same" }, world.now);
  s.session("s2").cost = 3;
  world.now = costly.nextAt;
  await tickJobs();
  const spending = active(costly);
  assert.ok(spending);
  assert.equal(store.getRun(spending.id).cost_before, 3, "read just before the prompt");
  s.session("s2").cost = 3.5;
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(active(costly).id, spending.id, "fifty cents of its own: not over");
  s.session("s2").cost = 4.2;
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(store.lastRun(costly.id).result, "Stopped at $1.00");
  assert.deepEqual(s.aborted, ["s1", "s2"]);
  // An unknown cost stops nothing.
  const blind = addJob({ name: "blind", maxCost: 0.5 }, world.now);
  world.now = blind.nextAt;
  await tickJobs();
  s.session("s3").cost = "unknown";
  world.now += 5 * MINUTE;
  await tickJobs();
  assert.equal(active(blind).state, "running");
  // Over the cost while the user's own message is the current turn: the run ends, the turn goes on.
  s.session("s3").prompt("And now something else").settled = false;
  s.session("s3").cost = 2;
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(store.lastRun(blind.id).result, "Stopped at $0.50");
  assert.deepEqual(s.aborted, ["s1", "s2"], "the user's turn is not aborted");
});

test("take-over: a run the other server prompted is finished here, without a second prompt", async (t) => {
  const world = harness(t);
  const { s } = world;
  const job = addJob();
  const { run, lease } = store.admitRun(job.id, job.nextAt, false, job.nextAt);
  store.recordRunSession(run.id, lease, "s1", 0, job.nextAt);
  s.entries.set(entryIdOf(run.id), { state: "delivered", error: null, mayHaveBeenSent: false });
  s.session("s1").prompt(jobMessage(job, run), { clientMessageId: entryIdOf(run.id), timestamp: job.nextAt }).settled = false;
  rawRun(run.id, "lease_at = ?", job.nextAt - store.LEASE_MS - 1);
  world.now = job.nextAt + 2 * MINUTE;
  await tickJobs();
  assert.equal(s.sent.length, 0, "the entry's receipt answers, so nothing is prompted twice");
  assert.deepEqual(s.started, []);
  const taken = store.getRun(run.id);
  assert.notEqual(taken.lease_id, lease.id);
  assert.equal(taken.state, "running");
  assert.equal(taken.begun_at, job.nextAt, "begun at its message's time");
  s.session("s1").answer("Done.\nResult: ok").settled = true;
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(store.lastRun(job.id).result, "ok");
  assert.equal(s.sent.length, 0);
});

test("take-over in each state prompts once at most", async (t) => {
  // After the session was written, before the add: this server prompts, into that session.
  {
    const world = harness(t);
    const { s } = world;
    const job = addJob();
    const { run } = abandoned(job, { session: "s1" });
    world.now = job.nextAt + MINUTE;
    await tickJobs();
    assert.deepEqual(s.sent.map((entry) => [entry.runId, entry.sessionId]), [[run.id, "s1"]], "the session on the row is used, once");
    assert.deepEqual(s.started, [], "no second session");
    assert.equal(active(job).state, "running");
  }
  // After the add, before the delivery: the outbox here delivers it.
  {
    const world = harness(t);
    const { s } = world;
    const job = addJob();
    const { entryId } = abandoned(job, { session: "s1" });
    s.entries.set(entryId, { state: "held", error: null, mayHaveBeenSent: false });
    world.now = job.nextAt + MINUTE;
    await tickJobs();
    assert.equal(s.sent.length, 0, "a held entry is still being delivered by the outbox");
    assert.equal(active(job).state, "starting");
  }
  // A failed entry omp may have had, but the message is in the transcript: the run goes on.
  {
    const world = harness(t);
    const { s } = world;
    const job = addJob();
    const { entryId, prompt } = abandoned(job, { session: "s1", prompt: "Summarize the inbox." });
    s.entries.set(entryId, { state: "failed", error: "lost reply", mayHaveBeenSent: true });
    s.session("s1").prompt(prompt.text, prompt).settled = false;
    world.now = job.nextAt + MINUTE;
    await tickJobs();
    assert.equal(s.sent.length, 0);
    assert.equal(active(job).state, "running");
  }
  // A failed entry omp never had: failed with its error.
  {
    const world = harness(t);
    const { s } = world;
    const job = addJob();
    const { entryId } = abandoned(job, { session: "s1" });
    s.entries.set(entryId, { state: "failed", error: "No such model", mayHaveBeenSent: false });
    world.now = job.nextAt + MINUTE;
    await tickJobs();
    assert.deepEqual(results(job), [["failed", "No such model"]]);
    assert.equal(s.sent.length, 0);
  }
  // Stopped while its prompt was still held: taken back, not sent.
  {
    const world = harness(t);
    const { s } = world;
    const job = addJob();
    const { entryId } = abandoned(job, { session: "s1" });
    s.entries.set(entryId, { state: "held", error: null, mayHaveBeenSent: false });
    store.requestStop(job.id, job.nextAt);
    world.now = job.nextAt + MINUTE;
    await tickJobs();
    assert.deepEqual(s.sent, []);
    assert.deepEqual(s.removed, [{ sessionId: "s1", entryId }]);
    assert.deepEqual(results(job), [["failed", "Stopped by you"]]);
  }
});

test("a failed entry omp may have had fails the run only once the message is proven absent", async (t) => {
  const world = harness(t);
  const { s } = world;
  const job = addJob({ maxMinutes: 1 });
  // The outbox lost its reply right after the add; omp has the prompt and works on it.
  s.deliver = false;
  s.onSend = (runId) => {
    s.entries.set(entryIdOf(runId), { state: "failed", error: "lost reply", mayHaveBeenSent: true });
    s.session("s1").settled = false;
  };
  world.now = job.nextAt;
  await tickJobs();
  const run = active(job);
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(active(job).id, run.id, "a working session fails nothing");
  assert.equal(s.sent.length, 1);
  // omp settled without the message, and the transcript does not have it: two quiet minutes prove it absent.
  s.session("s1").settled = true;
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(active(job).id, run.id, "not yet");
  assert.equal(store.getRun(run.id).quiet_since, world.now);
  world.now += QUIET_MS + SECOND;
  await fire(world);
  assert.deepEqual(results(job), [["failed", "lost reply"]]);
  assert.equal(s.sent.length, 1, "never prompted twice");
});

test("stop: before the beginning the held prompt is taken back; dispatched, it is aborted once begun; after it the session is aborted", async (t) => {
  // Held: taken back, nothing aborted.
  {
    const world = harness(t);
    const { s } = world;
    s.deliver = false;
    const job = addJob();
    world.now = job.nextAt;
    await tickJobs();
    const run = active(job);
    s.entries.set(entryIdOf(run.id), { state: "held", error: null, mayHaveBeenSent: false });
    assert.equal(store.requestStop(job.id, world.now), "requested");
    await settle();
    await tickJobs();
    assert.deepEqual(s.removed, [{ sessionId: "s1", entryId: entryIdOf(run.id) }]);
    assert.deepEqual(results(job), [["failed", "Stopped by you"]]);
    assert.deepEqual(s.aborted, []);
    assert.deepEqual(s.published, [], "a run the user stopped tells nothing");
    assert.equal(s.entries.size, 0);
  }
  // Begun: aborted.
  {
    const world = harness(t);
    const { s } = world;
    const job = addJob();
    world.now = job.nextAt;
    await tickJobs();
    assert.equal(store.requestStop(job.id, world.now), "requested");
    await tickJobs();
    assert.deepEqual(s.aborted, ["s1"]);
    assert.deepEqual(results(job), [["failed", "Stopped by you"]]);
    assert.deepEqual(s.published, []);
    assert.equal(s.removed.length, 0);
  }
  // Dispatched at that moment: looked at again, then aborted once begun.
  {
    const world = harness(t);
    const { s } = world;
    s.deliver = false;
    const job = addJob();
    world.now = job.nextAt;
    await tickJobs();
    const run = active(job);
    s.entries.set(entryIdOf(run.id), { state: "held", error: null, mayHaveBeenSent: false });
    s.removeOutcome = "dispatched";
    assert.equal(store.requestStop(job.id, world.now), "requested");
    await tickJobs();
    assert.equal(active(job).id, run.id, "dispatched: nothing is decided");
    assert.deepEqual(s.aborted, []);
    // omp has it now.
    s.entries.set(entryIdOf(run.id), { state: "delivered", error: null, mayHaveBeenSent: false });
    s.session("s1").prompt("Summarize the inbox.", { clientMessageId: entryIdOf(run.id), timestamp: world.now }).settled = false;
    world.now += 15 * SECOND;
    await fire(world);
    assert.deepEqual(s.aborted, ["s1"]);
    assert.deepEqual(results(job), [["failed", "Stopped by you"]]);
  }
  // Stopped before anything was sent: ended at once, nothing sent.
  {
    const world = harness(t);
    const { s } = world;
    const job = addJob({ where: "same" });
    s.ready.set("own", "busy");
    store.setJobSession(job.id, "own");
    s.session("own");
    world.now = job.nextAt;
    await tickJobs();
    assert.equal(store.requestStop(job.id, world.now), "requested");
    await tickJobs();
    assert.deepEqual(s.sent, []);
    assert.deepEqual(results(job), [["failed", "Stopped by you"]]);
  }
});

test("the user writing in the session meanwhile: the run ends by the answer before their prompt and never aborts their turn", async (t) => {
  const world = harness(t);
  const { s } = world;
  const job = addJob({ tells: "never" });
  world.now = job.nextAt;
  await tickJobs();
  const session = s.session("s1");
  session.answer("Result: all good").prompt("Thanks, now do more.").settled = false;
  world.now += 15 * SECOND;
  await fire(world);
  assert.ok(active(job), "nothing is read while the session works");
  session.answer("Result: something else").settled = true;
  world.now += 15 * SECOND;
  await fire(world);
  assert.deepEqual(results(job), [["worked", "all good"]], "the run's turn ended with the user's prompt");
  assert.deepEqual(s.aborted, [], "the user's turn is not the run's to abort");
  assert.deepEqual(s.published, []);
  // The user's own turn after a finished answer, then Stop: the run ends by that answer, and their turn is never aborted.
  const other = addJob({ name: "other" }, world.now);
  world.now = other.nextAt;
  await tickJobs();
  const running = active(other);
  assert.ok(running);
  s.session(running.sessionId).answer("Result: half way done").prompt("Actually wait").settled = false;
  assert.equal(store.requestStop(other.id, world.now), "requested");
  await tickJobs();
  assert.deepEqual(results(other), [["worked", "half way done"]], "the answer it had is its end, Stop or not");
  assert.equal(store.lastRun(other.id).id, running.id);
  assert.deepEqual(s.aborted, []);
  // A message while the run still works steers the run's own turn: the answer goes on past it, and Stop aborts that turn.
  const steered = addJob({ name: "steered" }, world.now);
  world.now = steered.nextAt;
  await tickJobs();
  const still = active(steered);
  assert.ok(still);
  s.session(still.sessionId).answer("Let me check.", { stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] }).prompt("And the drafts too").settled = false;
  world.now += 15 * SECOND;
  await fire(world);
  assert.ok(active(steered), "the run goes on: the user's message steered its turn");
  s.session(still.sessionId).answer("Result: all checked").settled = true;
  world.now += 15 * SECOND;
  await fire(world);
  assert.deepEqual(results(steered), [["worked", "all checked"]], "ended by the answer past the steer");
  const stopped = addJob({ name: "stopped" }, world.now);
  world.now = stopped.nextAt;
  await tickJobs();
  const mid = active(stopped);
  assert.ok(mid);
  s.session(mid.sessionId).answer("Working.", { stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] }).prompt("Quick, also this").settled = false;
  assert.equal(store.requestStop(stopped.id, world.now), "requested");
  await tickJobs();
  assert.equal(store.lastRun(stopped.id).result, "Stopped by you");
  assert.ok(s.aborted.includes(mid.sessionId), "the steered turn is still the run's, so Stop aborts it");
  assert.equal(s.aborted.includes(still.sessionId), false, "while the steered run went on, nothing aborted it");
});

test("the start limit ends a run whose session never took the prompt; a prompt still held is taken back first; an emptied session is replaced", async (t) => {
  const world = harness(t);
  const { s } = world;
  // An hour waiting for the busy own session: "Its session was busy".
  const OWN = "own-session";
  const own = addJob({ name: "own", where: "same", tells: "never", schedule: { kind: "once", at: T0 + 10 * MINUTE } });
  store.setJobSession(own.id, OWN);
  s.ready.set(OWN, "busy");
  world.now = own.nextAt;
  await tickJobs();
  assert.ok(active(own), "the run waits");
  world.now = own.nextAt + 59 * MINUTE;
  await tickJobs();
  assert.ok(active(own), "not yet");
  world.now = own.nextAt + 60 * MINUTE;
  await tickJobs();
  assert.deepEqual(results(own), [["failed", "Its session was busy"]]);
  assert.deepEqual(s.sent, [], "nothing was sent");

  // A run taken over while its computer is offline: an hour after its start, "It did not start".
  const away = addJob({ name: "away", tells: "never", schedule: { kind: "once", at: T0 + 10 * MINUTE } });
  const { run: awayRun } = abandoned(away, { session: OWN });
  s.hosts.set("local", "offline");
  rawRun(awayRun.id, "started_at = ?", world.now - 60 * MINUTE);
  await tickJobs();
  assert.deepEqual(results(away), [["failed", "It did not start"]]);
  s.hosts.set("local", "online");

  // A session whose state stays unknown, for a run that had waited: "Its session was busy".
  const unsure = addJob({ name: "unsure", where: "same", tells: "never", schedule: { kind: "once", at: T0 + 10 * MINUTE } });
  const { run: unsureRun } = abandoned(unsure, { session: OWN });
  s.ready.set(OWN, "unknown");
  rawRun(unsureRun.id, "started_at = ?, waiting = ?", world.now - 60 * MINUTE, 1);
  await tickJobs();
  assert.deepEqual(results(unsure), [["failed", "Its session was busy"]]);
  assert.deepEqual(s.sent, [], "still nothing was sent");

  // A prompt still held by the outbox an hour after the start is taken back before the run ends.
  const held = addJob({ name: "held", tells: "never", schedule: { kind: "once", at: T0 + 10 * MINUTE } });
  const { run: heldRun, entryId } = abandoned(held, { session: OWN });
  s.entries.set(entryId, { state: "waiting_host", error: null, mayHaveBeenSent: false });
  rawRun(heldRun.id, "started_at = ?", world.now - 60 * MINUTE);
  await tickJobs();
  assert.deepEqual(results(held), [["failed", "It did not start"]]);
  assert.deepEqual(s.removed.map(({ entryId: id }) => id), [entryId], "taken back first");
  assert.equal(s.entries.has(entryId), false);
  assert.deepEqual(s.sent, []);

  // A take-over whose empty new session was ended meanwhile starts another: the prompt goes there, with cost before 0.
  const emptied = addJob({ name: "emptied", tells: "never", schedule: { kind: "once", at: world.now + 10 * MINUTE } });
  const { run: emptyRun } = abandoned(emptied, { session: OWN });
  s.ready.set(OWN, "gone");
  await tickJobs();
  assert.deepEqual(s.started.map(({ sessionId }) => sessionId), ["s1"], "another session is started");
  assert.deepEqual(s.sent.map(({ sessionId }) => sessionId), ["s1"]);
  assert.equal(store.getRun(emptyRun.id).session_id, "s1");
  assert.equal(store.getRun(emptyRun.id).cost_before, 0);
});

test("the looks of the held runs go at once: a slow start delays no other run", async (t) => {
  const world = harness(t);
  const { s } = world;
  const slow = addJob({ name: "slow", tells: "never" });
  const quick = addJob({ name: "quick", tells: "never" });
  const start = world.api.startSession;
  let release;
  world.api.startSession = async (job, name) => {
    if (job.name === "slow") await new Promise((resolve) => { release = resolve; });
    return start(job, name);
  };
  world.now = slow.nextAt;
  const done = tickJobs();
  await settle();
  assert.deepEqual(s.sent.map(({ sessionId }) => sessionId), ["s1"], "the quick job's prompt went out while the slow start waits");
  assert.equal(active(quick).state, "running");
  release();
  await done;
  assert.deepEqual(s.sent.map(({ sessionId }) => sessionId), ["s1", "s2"]);
  assert.ok(active(slow));
});

test("before the first answer: a handed-off prompt is a begun run, so Stop and the limits abort; a settled session is quiet; a removed prompt fails", async (t) => {
  const world = harness(t);
  const { s } = world;
  const job = addJob({ maxMinutes: 1, tells: "never" });
  world.now = job.nextAt;
  await tickJobs();
  const run = active(job);
  assert.ok(run);
  assert.equal(run.state, "running", "omp's own receipt of the prompt makes the run begun before its file exists");
  assert.equal(run.begun, true);
  assert.equal(s.session("s1").saved, false, "no file yet");
  assert.equal(s.looks[0].needTranscript, true, "the transcript is read while the row is not begun");
  // Simply working: the whole transcript is not read for it.
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(s.looks.at(-1).needTranscript, false, "a begun run in a working session reads nothing");
  // Stop aborts the session's turn all the same.
  assert.equal(store.requestStop(job.id, world.now), "requested");
  await tickJobs();
  assert.deepEqual(s.aborted, ["s1"]);
  assert.deepEqual(results(job), [["failed", "Stopped by you"]]);
  // The minutes limit too.
  const slow = addJob({ name: "slow", maxMinutes: 1, tells: "never" }, world.now);
  world.now = slow.nextAt;
  await tickJobs();
  world.now += 61 * SECOND;
  await fire(world);
  assert.deepEqual(results(slow), [["failed", "Stopped after 1 min"]]);
  assert.ok(s.aborted.includes(s.sent.at(-1).sessionId));
  // A session that settles without ever answering: the quiet clock runs without a file, and "No answer" follows.
  const quiet = addJob({ name: "quiet", maxMinutes: null, tells: "never" }, world.now);
  world.now = quiet.nextAt;
  await tickJobs();
  s.session(s.sent.at(-1).sessionId).settled = true;
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(store.getRun(active(quiet).id).quiet_since, world.now, "the quiet clock starts without a file");
  world.now += QUIET_MS + SECOND;
  await fire(world);
  assert.deepEqual(results(quiet), [["failed", "No answer"]]);
  // The user took the prompt out of the queue: the run fails, and tells nothing.
  const removed = addJob({ name: "removed", tells: "always" }, world.now);
  s.onSend = (runId) => s.entries.set(entryIdOf(runId), { state: "delivered", error: null, mayHaveBeenSent: false, settlement: "none" });
  world.now = removed.nextAt;
  await tickJobs();
  assert.deepEqual(results(removed), [["failed", "Its prompt was removed"]]);
  assert.equal(s.published.some((event) => event.detail === "Its prompt was removed"), false);
});

test("stopping is done once the session really is: a refused abort or kill is tried again on the next look; work that outlives the abort gets omp killed", async (t) => {
  const warned = captureWarnings(t);
  const world = harness(t);
  const { s } = world;
  const job = addJob({ tells: "never" });
  world.now = job.nextAt;
  await tickJobs();
  // omp refuses the abort: the run stays active, its Stop still asked for.
  s.abortError = "refused";
  assert.equal(store.requestStop(job.id, world.now), "requested");
  await tickJobs();
  assert.ok(active(job), "not ended on a refused abort");
  assert.ok(s.aborted.includes("s1"), "the abort was asked for");
  assert.equal(store.getRun(active(job).id).stop_at !== null, true);
  // Accepted, but the session stays busy and omp cannot be killed: still not ended.
  s.abortError = null;
  s.quietAfterAbort = false;
  s.killError = "no channel";
  world.now += 15 * SECOND;
  await fire(world);
  assert.ok(active(job), "not ended while omp could not be killed");
  assert.deepEqual(s.quietChecks.at(-1), { sessionId: "s1", waitMs: ABORT_QUIET_MS }, "omp gets its five seconds to go quiet");
  const kills = s.killed.length;
  assert.ok(kills > 0, "the kill was tried");
  assert.ok(warned.some((line) => line.includes("could not be stopped")));
  // The kill works: the run ends.
  s.killError = null;
  world.now += 15 * SECOND;
  await fire(world);
  assert.ok(s.killed.length > kills);
  assert.deepEqual(results(job), [["failed", "Stopped by you"]]);
  assert.equal(active(job), undefined);
  // Quiet after the abort: nothing is killed.
  const before = s.killed.length;
  const calm = addJob({ name: "calm", tells: "never" }, world.now);
  world.now = calm.nextAt;
  await tickJobs();
  assert.equal(store.requestStop(calm.id, world.now), "requested");
  s.quietAfterAbort = true;
  await tickJobs();
  assert.deepEqual(results(calm), [["failed", "Stopped by you"]]);
  assert.equal(s.killed.length, before, "a quiet session is not killed");
});

test("a `same` job's run stores its own cost, the session's total minus the one before; unknown when either is", async (t) => {
  const world = harness(t);
  const { s } = world;
  const job = addJob({ where: "same", maxCost: null, maxMinutes: null });
  store.setJobSession(job.id, "own");
  s.session("own").cost = 0.03;
  world.now = job.nextAt;
  await tickJobs();
  s.session("own").answer("Result: done").settled = true;
  s.session("own").cost = 0.1;
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(store.lastRun(job.id).cost, 0.07);
  s.session("own").cost = "unknown";
  world.now = job.nextAt + 30 * MINUTE;
  await tickJobs();
  assert.equal(store.getRun(active(job).id).cost_before, null, "no starting cost");
  s.session("own").answer("Result: again").settled = true;
  s.session("own").cost = 0.2;
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(store.lastRun(job.id).cost, null, "so no cost of its own");
});

test("a cost limit with an unreadable starting cost waits for a readable one; an hour without an entry ends the run as never started", async (t) => {
  const world = harness(t);
  const { s } = world;
  const job = addJob({ where: "same", maxCost: 2 });
  store.setJobSession(job.id, "own");
  s.session("own").cost = "unknown";
  world.now = job.nextAt;
  await tickJobs();
  assert.deepEqual(s.sent, [], "not sent without a starting cost");
  assert.ok(active(job));
  s.session("own").cost = 0.5;
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(s.sent.length, 1);
  assert.equal(store.getRun(active(job).id).cost_before, 0.5);
  // The outbox keeps refusing the add: past the hour the run ends, asked no more.
  const full = addJob({ name: "full", tells: "never", schedule: { kind: "once", at: world.now + 10 * MINUTE } });
  s.sendOutcome = "retry";
  world.now = full.nextAt;
  await tickJobs();
  const asked = s.sent.length;
  assert.ok(asked > 1, "asked, and refused");
  assert.equal(active(full).state, "starting");
  world.now = full.nextAt + 60 * MINUTE;
  await tickJobs();
  assert.deepEqual(results(full), [["failed", "It did not start"]]);
  assert.equal(s.sent.length, asked, "not asked again past the hour");
});

test("held leases are renewed on their own 20 s timer, apart from the passes; it stops with the runner", async (t) => {
  const world = harness(t);
  const { s } = world;
  const job = addJob({ maxMinutes: null });
  world.now = job.nextAt;
  await tickJobs();
  const run = active(job);
  assert.equal(store.getRun(run.id).lease_at, world.now);
  const lease = world.timers.find((timer) => timer.live && timer.ms === LEASE_TICK_MS);
  assert.ok(lease, "a lease timer is armed while a run is held");
  world.now += 20 * SECOND;
  const looks = s.looks.length;
  lease.live = false;
  lease.fn();
  assert.equal(store.getRun(run.id).lease_at, world.now, "renewed without a look");
  assert.equal(s.looks.length, looks);
  stopJobs();
  assert.equal(world.timers.filter((timer) => timer.live).length, 0, "no timer outlives the runner");
});

test("a job edited to another folder while its run starts a session does not get that session bound as its own", async (t) => {
  const world = harness(t);
  const { s } = world;
  const job = addJob({ name: "mover", where: "same" });
  store.setJobSession(job.id, "old");
  s.ready.set("old", "gone");
  const start = world.api.startSession;
  let release;
  world.api.startSession = async (startedJob, name) => {
    await new Promise((resolve) => { release = resolve; });
    return start(startedJob, name);
  };
  world.now = job.nextAt;
  const done = tickJobs();
  await settle();
  store.updateJob(job.id, { ...INPUT, name: "mover", where: "same", cwd: "/elsewhere" }, world.now);
  release();
  await done;
  assert.equal(store.getJob(job.id).cwd, "/elsewhere");
  assert.equal(store.getJob(job.id).sameSessionId, null, "the session of the old folder is not the edited job's own");
  assert.equal(s.sent.length, 1, "the run under way still goes out");
});

test("error paths: a refused start, model or prompt fails the run with its message; a retry or a throw is looked at again", async (t) => {
  const warned = captureWarnings(t);
  const world = harness(t);
  const { s } = world;
  s.startError = "The folder is gone";
  const job = addJob();
  world.now = job.nextAt;
  await tickJobs();
  assert.deepEqual(results(job), [["failed", "The folder is gone"]]);
  assert.deepEqual(s.published.map((event) => event.detail), ["The folder is gone"]);
  store.setJobPaused(job.id, true, world.now);
  s.startError = null;
  s.configureError = "Unknown model";
  const misconfigured = addJob({ name: "misconfigured" }, world.now);
  world.now = misconfigured.nextAt;
  await tickJobs();
  assert.deepEqual(results(misconfigured), [["failed", "Unknown model"]]);
  assert.deepEqual(s.sent, [], "nothing was prompted");
  store.setJobPaused(misconfigured.id, true, world.now);
  s.configureError = null;
  s.sendOutcome = { rejected: "400 message_refused" };
  const refused = addJob({ name: "refused" }, world.now);
  world.now = refused.nextAt;
  await tickJobs();
  assert.deepEqual(results(refused), [["failed", "The prompt was refused (400 message_refused)"]]);
  assert.equal(s.sent.length, 1);
  store.setJobPaused(refused.id, true, world.now);
  s.sendOutcome = "retry";
  const retried = addJob({ name: "retried" }, world.now);
  world.now = retried.nextAt;
  await tickJobs();
  assert.equal(active(retried).state, "starting", "nothing was stored: the next look sends again");
  assert.equal(s.sent.length, 3, "the pass the admission woke asks again at once");
  s.sendOutcome = "ok";
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(active(retried).state, "running");
  assert.equal(s.sent.length, 4);
  store.setJobPaused(retried.id, true, world.now);
  s.sendError = "outbox down";
  const thrown = addJob({ name: "thrown" }, world.now);
  world.now = thrown.nextAt;
  await tickJobs();
  assert.match(warned.at(-1), /run .* could not be looked at: outbox down/);
  assert.ok(active(thrown), "the run is still held");
  assert.equal(s.sent.length, 6);
  s.sendError = null;
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(active(thrown).state, "running");
  assert.equal(s.sent.length, 7);
  // A session that cannot be looked at fails nothing.
  s.lookError = "host down";
  world.now += 15 * SECOND;
  await fire(world);
  assert.equal(active(thrown).state, "running");
  assert.ok(warned.some((line) => /could not be looked at: host down/.test(line)));
});

test("notifications by `tells`, told once by the host's notifier, by anyone a minute after the end", async (t) => {
  const world = harness(t);
  const { s } = world;
  const jobs = {
    always: addJob({ name: "always", tells: "always" }),
    changed: addJob({ name: "changed", tells: "changed" }),
    failed: addJob({ name: "failed", tells: "failed" }),
    never: addJob({ name: "never", tells: "never" }),
  };
  const told = (from) => s.published.slice(from).map((event) => `${event.job.name}: ${event.detail}`).sort();
  const answerAll = (text) => {
    for (const job of Object.values(jobs)) s.session(store.activeRun(job.id).sessionId).answer(text).settled = true;
  };
  const runAll = async () => {
    for (const job of Object.values(jobs)) store.admitManualRun(job.id, world.now);
    await settle();
    await tickJobs();
  };
  const lookAll = async () => {
    world.now += 15 * SECOND;
    await fire(world);
  };
  world.now = jobs.always.nextAt;
  await tickJobs();
  answerAll("Result: all good");
  let from = s.published.length;
  await lookAll();
  assert.deepEqual(told(from), ["always: all good", "changed: all good"], "a worked, changed run tells `always` and `changed`");
  await runAll();
  answerAll("No change: same as before");
  from = s.published.length;
  await lookAll();
  assert.deepEqual(told(from), ["always: same as before"], "an unchanged run tells only `always`");
  await runAll();
  answerAll("Failed: could not read");
  from = s.published.length;
  await lookAll();
  assert.deepEqual(told(from), ["always: Failed: could not read", "changed: Failed: could not read", "failed: Failed: could not read"], "a failed run tells `always`, `changed` and `failed`");
  // Not this server's to send: anyone may a minute after the end.
  s.notifier = false;
  await runAll();
  answerAll("Result: told late");
  from = s.published.length;
  await lookAll();
  assert.deepEqual(s.published.slice(from), [], "the host's notifier sends it");
  world.now += 30 * SECOND;
  await tickJobs();
  assert.deepEqual(s.published.slice(from), []);
  world.now += 31 * SECOND;
  await tickJobs();
  assert.deepEqual(told(from), ["always: told late", "changed: told late"], "any server may after 60 s");
  world.now += MINUTE;
  await tickJobs();
  assert.equal(s.published.length, from + 2, "told once");
});

test("a session move is followed by its runs and the job's own session", async (t) => {
  const world = harness(t);
  const job = addJob({ where: "same" });
  world.now = job.nextAt;
  await tickJobs();
  const run = active(job);
  assert.equal(store.getJob(job.id).sameSessionId, "s1", "the job's first run gives it its session");
  await settle();
  move("s1", "s1-moved");
  assert.equal(store.getRun(run.id).session_id, "s1-moved");
  assert.equal(store.getJob(job.id).sameSessionId, "s1-moved");
});

test("the end of a run is decided from what one look saw", () => {
  const base = {
    id: "r1", job_id: "j1", job_name: "Morning brief", job_cwd: "/work", slot_at: T0, started_at: T0, ended_at: null, state: "starting",
    late: 0, manual: 0, begun: 0, begun_at: null, waiting: 0, waited_ms: 0, unchanged: 0, result: null, answer: null, session_id: "s1",
    host_id: "local", cost: null, cost_before: 0, lease_id: "l", lease_at: T0, quiet_since: null, stop_at: null, notify: 0, notified_at: null,
    looked_at: T0, max_minutes: 30, max_cost: 2, tells: "always",
  };
  const row = (extra) => ({ ...base, ...extra });
  const begun = (extra = {}) => row({ state: "running", begun: 1, begun_at: T0, ...extra });
  const done = { begun: true, begunAt: T0, answer: { text: "Done.\nResult: ok", finished: true, stopReason: "stop" }, laterPrompt: false };
  const facts = (extra) => ({ run: begun(), entry: undefined, child: { kind: "live", settled: true, awaitingInput: false }, transcript: done, cost: 0.1, now: T0 + MINUTE, ...extra });
  const working = { kind: "live", settled: false, awaitingInput: false };
  const working_ = (extra) => decideRun(facts({ child: working, ...extra }));

  // Still working: go, and the look's progress says begun.
  assert.deepEqual(working_({}), { kind: "go", progress: { begun: true, begunAt: T0, waiting: false, waitedMs: 0, quietSince: null } });
  // The result line: worked, failed, unchanged, none.
  assert.deepEqual(decideRun(facts({})), { kind: "end", end: { state: "worked", result: "ok", cost: 0.1, answer: "Done.\nResult: ok", unchanged: false, notify: true, begunAt: T0 } }, "the final answer is kept for the next `changed` prompt");
  const failed = decideRun(facts({ transcript: { ...done, answer: { text: "**Failed:** the disk is full", finished: true, stopReason: "stop" } } }));
  assert.equal(failed.kind, "end");
  assert.equal(failed.end.state, "failed");
  assert.equal(failed.end.result, "Failed: the disk is full");
  const noChange = { ...done, answer: { text: "No change: same as yesterday", finished: true, stopReason: "stop" } };
  const unchanged = decideRun(facts({ transcript: noChange }));
  assert.equal(unchanged.end.state, "worked");
  assert.equal(unchanged.end.unchanged, true);
  assert.equal(unchanged.end.result, "same as yesterday");
  assert.equal(unchanged.end.notify, true, "`always` tells an unchanged run");
  assert.equal(decideRun(facts({ run: begun({ tells: "changed" }), transcript: noChange })).end.notify, false, "`changed` does not");
  // An error and an abort end it with their message.
  assert.equal(decideRun(facts({ transcript: { ...done, answer: { text: "", finished: true, stopReason: "error", errorMessage: "Provider down" } } })).end.result, "Provider down");
  assert.equal(decideRun(facts({ transcript: { ...done, answer: { text: "", finished: true, stopReason: "aborted" } } })).end.result, "Stopped");
  // No finished answer: two quiet minutes, then "No answer"; the child gone, "The session stopped before it finished".
  const unfinished = { begun: true, begunAt: T0, answer: { text: "Let me check…", finished: false, stopReason: "toolUse" }, laterPrompt: false };
  assert.equal(working_({ transcript: unfinished }).kind, "go");
  assert.equal(decideRun(facts({ transcript: unfinished })).kind, "go", "the clock starts");
  assert.equal(decideRun(facts({ transcript: unfinished, run: begun({ quiet_since: T0 }), now: T0 + QUIET_MS - 1 })).kind, "go", "not yet");
  assert.equal(decideRun(facts({ transcript: unfinished, run: begun({ quiet_since: T0 }), now: T0 + QUIET_MS })).end.result, "No answer");
  assert.equal(decideRun(facts({ transcript: unfinished, child: { kind: "none" }, run: begun({ quiet_since: T0 }), now: T0 + QUIET_MS })).end.result, "The session stopped before it finished");
  assert.equal(decideRun(facts({ transcript: "gone", child: { kind: "none" }, run: begun({ quiet_since: T0 }), now: T0 + QUIET_MS })).end.result, "The session stopped before it finished");
  assert.equal(working_({ transcript: null }).kind, "go", "an unreadable transcript decides nothing");
  // A computer that cannot be reached: the user's Stop ends the run saying so, and a limit waits for it.
  const away = { kind: "unknown" };
  const unreachable = decideRun(facts({ child: away, transcript: null, run: begun({ stop_at: T0, max_minutes: 1 }), now: T0 + 10 * MINUTE }));
  assert.equal(unreachable.kind, "end", "nothing to abort on a computer that cannot be reached");
  assert.equal(unreachable.end.result, "Stopped by you; its computer could not be reached");
  assert.equal(working_({ child: away, transcript: null, run: begun({ max_minutes: 1 }), now: T0 + 10 * MINUTE }).kind, "go", "a limit waits for the computer");
  // Time nobody looked is no working time: nine hours without a look do not trip the minutes limit.
  const after = working_({ run: begun({ max_minutes: 30, looked_at: T0 }), now: T0 + 9 * 60 * MINUTE + 90 * SECOND });
  assert.equal(after.kind, "go");
  assert.equal(after.progress.waitedMs, 9 * 60 * MINUTE, "the gap past one lease counts as waited");
  // Once someone else's message follows the run's, a limit ends the run without aborting their turn; the user's Stop still aborts.
  const steered = { ...unfinished, foreign: true, laterPrompt: false };
  assert.equal(working_({ transcript: steered, run: begun({ max_minutes: 1 }), now: T0 + MINUTE + SECOND }).kind, "end", "a limit does not abort a steered turn");
  assert.equal(working_({ transcript: steered, run: begun({ stop_at: T0 }) }).kind, "abort", "the user's Stop does");
  // The run's own cost is what it stores.
  assert.equal(decideRun(facts({ run: begun({ cost_before: 0.03 }), cost: 0.1 })).end.cost, 0.07);
  assert.equal(decideRun(facts({ run: begun({ cost_before: null }), cost: 0.1 })).end.cost, null);
  assert.equal(decideRun(facts({ cost: "unknown" })).end.cost, null);
  // A live, settled session whose transcript cannot be read: no end, no quiet clock; the limits and Stop still count.
  const settled = { kind: "live", settled: true, awaitingInput: false };
  const blind = decideRun(facts({ child: settled, transcript: null, run: begun({ quiet_since: T0 }), now: T0 + QUIET_MS }));
  assert.equal(blind.kind, "go", "not \"No answer\"");
  assert.equal(blind.progress.quietSince, null, "the quiet clock neither starts nor is kept");
  assert.equal(decideRun(facts({ child: settled, transcript: null })).progress.quietSince, null);
  assert.equal(decideRun(facts({ child: settled, transcript: null, run: begun({ stop_at: T0 }) })).kind, "end", "Stop ends it, with nothing to abort");
  assert.equal(decideRun(facts({ child: settled, transcript: null, run: begun({ max_minutes: 1 }), now: T0 + MINUTE + SECOND })).end.result, "Stopped after 1 min");
  // Limits.
  assert.deepEqual(working_({ run: begun({ max_minutes: 1 }), now: T0 + MINUTE + SECOND }), { kind: "abort", end: { state: "failed", result: "Stopped after 1 min", cost: 0.1, answer: null, unchanged: false, notify: true, begunAt: T0 } });
  assert.equal(working_({ run: begun({ max_cost: 0.5 }), cost: 0.6 }).kind, "abort");
  assert.equal(working_({ run: begun({ max_cost: 0.5 }), cost: 0.6 }).end.result, "Stopped at $0.50");
  assert.equal(working_({ run: begun({ max_cost: 0.5 }), cost: "unknown" }).kind, "go", "an unknown cost stops nothing");
  assert.equal(working_({ run: begun({ max_cost: 0.5, cost_before: null }), cost: 0.6 }).kind, "go", "nor one without a `cost_before`");
  const overQuiet = decideRun(facts({ run: begun({ max_minutes: 1 }), now: T0 + MINUTE + SECOND, transcript: unfinished }));
  assert.equal(overQuiet.kind, "end", "a quiet session is not aborted");
  assert.equal(overQuiet.end.result, "Stopped after 1 min");
  // A question waits, and the clock stands still.
  const asked = { kind: "live", settled: false, awaitingInput: true };
  const asking = decideRun(facts({ child: asked, run: begun({ max_minutes: 1 }) }));
  assert.equal(asking.kind, "go");
  assert.deepEqual([asking.progress.waiting, asking.progress.waitedMs], [true, MINUTE], "a look adds the time since the last one");
  assert.equal(decideRun(facts({ child: asked, run: begun({ max_minutes: 1, waited_ms: 5 * MINUTE, looked_at: T0 + 10 * MINUTE }), now: T0 + 11 * MINUTE })).kind, "abort", "only the time it waited is taken off");
  // The user's Stop aborts only the run's own turn.
  assert.equal(working_({ run: begun({ stop_at: T0 }) }).kind, "abort");
  assert.equal(working_({ run: begun({ stop_at: T0 }), transcript: { ...unfinished, laterPrompt: true } }).kind, "end");
  // Before the beginning: held is starting; failed without a doubt fails with its error; a lost reply waits for proof.
  const entryFacts = (entry, extra = {}) => decideRun(facts({ run: row(), entry, transcript: { begun: false, begunAt: null, answer: null, laterPrompt: false }, cost: null, child: working, ...extra }));
  const lost = { state: "failed", error: "lost", mayHaveBeenSent: true };
  assert.equal(entryFacts({ state: "held", error: null, mayHaveBeenSent: false }).kind, "go");
  assert.equal(entryFacts({ state: "delivering", error: null, mayHaveBeenSent: false }).kind, "go");
  assert.deepEqual(entryFacts({ state: "failed", error: "refused", mayHaveBeenSent: false }), { kind: "end", end: { state: "failed", result: "refused", cost: null, answer: null, unchanged: false, notify: true } });
  assert.equal(entryFacts(lost).kind, "go", "a working session proves nothing");
  assert.equal(entryFacts(lost, { child: { kind: "none" }, transcript: null }).kind, "go", "nor an unreadable transcript");
  assert.equal(entryFacts(lost, { child: { kind: "none" } }).kind, "go", "the clock starts");
  assert.equal(entryFacts(lost, { child: { kind: "none" }, run: row({ quiet_since: T0 }), now: T0 + QUIET_MS }).end.result, "lost");
  assert.deepEqual(entryFacts({ state: "held", error: null, mayHaveBeenSent: false }, { run: row({ stop_at: T0 }) }), { kind: "unsend", end: { state: "failed", result: "Stopped by you", cost: null, answer: null, unchanged: false, notify: false } });
  assert.equal(entryFacts({ state: "delivering", error: null, mayHaveBeenSent: false }, { run: row({ stop_at: T0 }) }).kind, "go", "dispatched: look again");
  assert.equal(entryFacts({ state: "delivered", error: null, mayHaveBeenSent: false }, { run: row({ stop_at: T0 }) }).end.result, "Stopped by you");
  assert.equal(entryFacts({ state: "delivered", error: null, mayHaveBeenSent: false }, { run: row({ started_at: T0 - 60 * MINUTE, waiting: 1 }) }).end.result, "Its session was busy");
  // The start limit takes a held prompt back first, so it cannot go out later; one dispatched ends the run at once.
  assert.deepEqual(entryFacts({ state: "waiting_host", error: null, mayHaveBeenSent: false }, { run: row({ started_at: T0 - 60 * MINUTE }) }), { kind: "unsend", end: { state: "failed", result: "It did not start", cost: null, answer: null, unchanged: false, notify: true } });
  assert.equal(entryFacts({ state: "held", error: null, mayHaveBeenSent: false }, { run: row({ started_at: T0 - 60 * MINUTE, waiting: 1 }) }).end.result, "Its session was busy");
  assert.equal(entryFacts({ state: "delivering", error: null, mayHaveBeenSent: false }, { run: row({ started_at: T0 - 60 * MINUTE }) }).kind, "end");
});

test("the transcript says whose message is whose, and what the run's answer is", () => {
  const jobPrompt = (text, extra = {}) => ({ role: "user", content: text, timestamp: 5, clientMessageId: "job-r1", ...extra });
  const none = { begun: false, begunAt: null, answer: null, laterPrompt: false, foreign: false };
  assert.deepEqual(transcriptFacts([], "r1"), none);
  assert.deepEqual(transcriptFacts([{ role: "user", content: "not this run" }], "r1"), none);
  // By origin when the entry carries no client message id; someone else's prompt after a finished answer ends the run's part.
  const byOrigin = transcriptFacts([
    { role: "user", content: "earlier" },
    { role: "user", content: "the job", timestamp: 9, origin: { v: 1, kind: "job", sentAt: iso(T0), job: { id: "j1", runId: "r1", name: "Morning brief", dueAt: iso(T0) } } },
    { role: "assistant", content: [{ type: "text", text: "Result: first" }], stopReason: "stop" },
    { role: "user", content: "someone else" },
    { role: "assistant", content: [{ type: "text", text: "their answer" }], stopReason: "stop" },
  ], "r1");
  assert.equal(byOrigin.begun, true);
  assert.equal(byOrigin.begunAt, 9);
  assert.equal(byOrigin.answer.text, "Result: first", "the answer ends at the next prompt that is not the run's");
  assert.equal(byOrigin.answer.finished, true);
  assert.equal(byOrigin.laterPrompt, true);
  // Their message while the run's answer is not over steers the run's turn: the answer goes on past it, to the final reply.
  const steered = transcriptFacts([
    jobPrompt("the job"),
    { role: "assistant", content: [{ type: "toolCall", id: "c", name: "bash", arguments: {} }], stopReason: "toolUse" },
    { role: "user", content: "and the drafts too" },
    { role: "assistant", content: [{ type: "text", text: "Result: done with both" }], stopReason: "stop" },
  ], "r1");
  assert.equal(steered.laterPrompt, false);
  assert.equal(steered.answer.text, "Result: done with both");
  assert.equal(steered.answer.finished, true);
  // The same for a message before any answer, as omp-web's resume prompt after a restart.
  const resumeMessages = [
    jobPrompt("the job"),
    { role: "user", content: "Resume: continue where you left off." },
    { role: "assistant", content: [{ type: "text", text: "Result: resumed" }], stopReason: "stop" },
  ];
  const resumed = transcriptFacts(resumeMessages, "r1", "Resume: continue where you left off.");
  assert.equal(resumed.laterPrompt, false);
  assert.equal(resumed.answer.text, "Result: resumed");
  assert.equal(resumed.foreign, false, "omp-web's resume prompt is nobody's turn");
  assert.equal(transcriptFacts(resumeMessages, "r1").foreign, true, "anyone else's message is");
  assert.equal(steered.foreign, true);
  assert.equal(byOrigin.foreign, true);
  // Their message after an answer that ended in an error or an abort does end the run's part.
  const errored = transcriptFacts([
    jobPrompt("the job"),
    { role: "assistant", content: [], stopReason: "error", errorMessage: "Provider down" },
    { role: "user", content: "try again" },
    { role: "assistant", content: [{ type: "text", text: "their answer" }], stopReason: "stop" },
  ], "r1");
  assert.equal(errored.laterPrompt, true);
  assert.equal(errored.answer.stopReason, "error");
  const own = transcriptFacts([
    jobPrompt("the job"),
    { role: "assistant", content: [{ type: "text", text: "working" }], stopReason: "toolUse" },
    jobPrompt("the job again", { clientMessageId: "job-r2", origin: { v: 1, kind: "job", sentAt: iso(T0), job: { id: "j1", runId: "r1", name: "x", dueAt: iso(T0) } } }),
    { role: "assistant", content: [{ type: "text", text: "Result: done" }], stopReason: "stop" },
  ], "r1");
  assert.equal(own.begunAt, 5, "the last of the run's own messages is where the answer starts");
  assert.equal(own.answer.text, "Result: done");
  assert.equal(own.answer.finished, true);
  assert.equal(own.laterPrompt, false, "the run's own message is not someone else's");
  assert.equal(own.foreign, false);
});

test("the texts: the session's name, the zone's clock, the prompt with the last answer", () => {
  const job = { ...INPUT, id: "j1", timeZone: "Asia/Kolkata", tells: "changed" };
  assert.equal(zonedIso("Asia/Kolkata", T0), "2026-12-31T19:30:00+05:30", "east of the server");
  assert.equal(zonedIso("America/Los_Angeles", T0), "2026-12-31T06:00:00-08:00", "west of it");
  assert.equal(zonedIso("Europe/Berlin", Date.UTC(2027, 2, 28, 0, 30)), "2027-03-28T01:30:00+01:00", "before the clock change");
  assert.equal(zonedIso("Europe/Berlin", Date.UTC(2027, 2, 28, 1, 30)), "2027-03-28T03:30:00+02:00", "after it");
  assert.equal(zonedIso("UTC", T0), "2026-12-31T14:00:00+00:00");
  assert.equal(sessionNameFor(job, T0), "Morning brief · 2026-12-31");
  assert.equal(sessionNameFor({ ...job, where: "same" }, T0), "Morning brief");
  const row = { id: "r1", slot_at: T0, late: 1, manual: 0 };
  assert.equal(jobMessage(job, row, { answer: "Nothing new.", endedAt: T0 - 5 * MINUTE }),
    `[Scheduled job "Morning brief", due 2026-12-31T19:30:00+05:30. Sent by omp-web, not typed by the user. Nobody is watching: decide small things yourself. End your last answer with one line: "Result: <one short sentence>", "No change: <one short sentence>" or "Failed: <one short sentence>".]\n\nSummarize the inbox.\n\nLast time (2026-12-31T19:25:00+05:30) you reported:\nNothing new.`);
  assert.equal(jobMessage({ ...job, tells: "always" }, row, { answer: "x", endedAt: T0 }).split("\n\n").length, 2, "only `changed` quotes the last answer");
  assert.deepEqual(jobOrigin(job, row, T0), { v: 1, kind: "job", sentAt: iso(T0), job: { id: "j1", runId: "r1", name: "Morning brief", dueAt: iso(T0), late: true } });
  assert.deepEqual(jobOrigin(job, { ...row, late: 0, manual: 1 }, T0).job, { id: "j1", runId: "r1", name: "Morning brief", dueAt: iso(T0), manual: true });
});
