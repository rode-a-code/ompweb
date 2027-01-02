import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Database } from "bun:sqlite";

const store = await import("./store.ts");
const { MAX_JOBS } = await import("./types.ts");

const T0 = 1_790_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const INPUT = {
  name: "Morning brief", prompt: "Summarize the inbox.", schedule: { kind: "every", minutes: 5 }, timeZone: "UTC",
  where: "new", hostId: "local", cwd: "/work", tells: "always", catchUp: true, maxMinutes: 30, maxCost: 2,
};
const DAILY = { ...INPUT, name: "Daily", schedule: { kind: "days", days: [1, 3, 5], time: "08:00" } };

/** A fresh agent dir; `reopen()` drops the cached handle, as a restart would. */
function isolated(t) {
  const dir = mkdtempSync(join(tmpdir(), "omp-jobs-store-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const connections = new Set();
  store.closeJobStore();
  t.after(() => {
    if (connections.has(globalThis.__ompJobStore?.db)) globalThis.__ompJobStore = undefined;
    store.closeJobStore();
    for (const connection of connections) connection.close(true);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "omp-web", "jobs.sqlite");
  return {
    dir,
    path,
    reopen: store.closeJobStore,
    /** A second connection to the same file: what another omp-web server looks like to this one. */
    other: () => {
      const connection = new Database(path);
      connections.add(connection);
      return connection;
    },
    /** Another server for real: a second process opens the same file and acts with the store's own code; `code` ends in a return. */
    otherServer: (code) => {
      const run = spawnSync(process.execPath, ["-e", `
        const store = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
        console.log(JSON.stringify(await (async () => { ${code} })()));
      `], { env: { ...process.env, PI_CODING_AGENT_DIR: dir }, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      return JSON.parse(run.stdout.trim());
    },
  };
}

const create = (input = INPUT, now = T0) => store.createJob(input, now).job;
const admit = (jobId, slotAt, now, late = false) => store.admitRun(jobId, slotAt, late, now);
const states = (jobId) => store.listRuns(jobId).map((run) => `${run.state}:${run.result ?? ""}`);

test("reading never creates the store; the first job does, owner-only", (t) => {
  const { path } = isolated(t);
  store.listJobs();
  store.getJob("none");
  store.listRuns("none");
  store.activeRun("none");
  store.lastRun("none");
  store.lastWorkedAnswer("none");
  store.dueJobs(T0);
  store.nextDueAt(T0);
  store.claimableRuns(T0);
  store.getRun("none");
  store.pendingNotifications();
  store.renameSessionJobs("a", "b");
  store.deleteJob("none");
  store.admitManualRun("none", T0);
  store.requestStop("none", T0);
  store.claimNotification("none", T0);
  assert.equal(store.jobRunMutesSession("s1", T0), false);
  assert.equal(store.storeVersion(), undefined);
  assert.equal(existsSync(path), false, "a read must not create the store");
  create();
  assert.equal(existsSync(path), true);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("a job is stored whole; its next run comes from its schedule; at most 100 jobs", (t) => {
  const { other } = isolated(t);
  const job = create({ ...DAILY, model: { provider: "anthropic", modelId: "claude-sonnet-4-5" }, thinkingLevel: "high", maxMinutes: null, maxCost: null }, T0);
  assert.deepEqual(store.getJob(job.id), {
    ...DAILY, model: { provider: "anthropic", modelId: "claude-sonnet-4-5" }, thinkingLevel: "high", maxMinutes: null, maxCost: null,
    id: job.id, createdAt: T0, updatedAt: T0, paused: false, anchorAt: T0, nextAt: job.nextAt, sameSessionId: null,
  });
  assert.equal(new Date(job.nextAt).toISOString(), "2026-09-23T08:00:00.000Z", "Wednesday 08:00 UTC after T0 (a Monday)");
  const insert = other().prepare("INSERT OR IGNORE INTO jobs (id, name, prompt, schedule, time_zone, place, host_id, cwd, tells, catch_up, created_at, updated_at, anchor_at) VALUES (?, 'j', 'p', ?, 'UTC', 'new', 'local', '/w', 'never', 0, ?, ?, 0)");
  for (let n = 1; n < MAX_JOBS; n++) insert.run(`extra-${n}`, JSON.stringify(INPUT.schedule), T0 + n, T0 + n);
  assert.equal(store.createJob(INPUT, T0).kind, "limit");
  assert.equal(store.listJobs().length, 100);
});

test("two servers admit one slot once: the first moves the job to its next slot, the second finds the slot gone", (t) => {
  const { otherServer } = isolated(t);
  const job = create();
  const slot = job.nextAt;
  assert.deepEqual(store.dueJobs(T0), [], "not due yet");
  const first = otherServer(`return store.admitRun(${JSON.stringify(job.id)}, ${slot}, false, ${slot});`);
  assert.equal(first.kind, "admitted", "server B takes the slot");
  assert.equal(store.getJob(job.id).nextAt, slot + 5 * MINUTE, "the job is on the next slot");
  assert.deepEqual(admit(job.id, slot, slot + 1), { kind: "taken" }, "server A finds the slot gone");
  assert.deepEqual(states(job.id), ["starting:"]);
  const run = store.getRun(first.run.id);
  assert.equal(run.lease_id, first.lease.id, "the run carries B's lease");
  assert.equal(run.slot_at, slot);
  assert.equal(run.host_id, "local");
  assert.equal(run.job_name, "Morning brief");
  // A slot due while the run is still active is recorded skipped.
  assert.deepEqual(store.dueJobs(slot + 5 * MINUTE).map((row) => row.id), [job.id]);
  assert.deepEqual(admit(job.id, slot + 5 * MINUTE, slot + 5 * MINUTE), { kind: "skipped" });
  assert.deepEqual(states(job.id), ["skipped:The run before it was still going", "starting:"]);
  assert.equal(store.getJob(job.id).nextAt, slot + 10 * MINUTE);
  assert.equal(store.listRuns(job.id)[0].late, false);
  assert.deepEqual(store.dueJobs(slot + 5 * MINUTE), [], "no longer due");
});

test("a late slot: one run with catch-up, one skipped run without, however many were missed; both jump to the first slot after now", (t) => {
  isolated(t);
  const caught = create(INPUT);
  const missed = create({ ...INPUT, catchUp: false });
  const now = caught.nextAt + 2 * HOUR + MINUTE;
  const slot = caught.nextAt;
  assert.deepEqual(admit(caught.id, slot, now, true).kind, "admitted");
  const run = store.listRuns(caught.id)[0];
  assert.equal(run.late, true, "ran late, once, whatever the number of missed slots");
  assert.equal(run.slotAt, slot, "for the slot that was missed");
  assert.equal(store.getJob(caught.id).nextAt, now + 5 * MINUTE - ((now - T0) % (5 * MINUTE)), "the first slot after now");
  assert.equal(store.skipMissed(missed.id, slot, now), true);
  assert.deepEqual(states(missed.id), ["skipped:ompweb was off"]);
  assert.equal(store.listRuns(missed.id)[0].late, true);
  assert.equal(store.getJob(missed.id).nextAt, store.getJob(caught.id).nextAt);
  assert.equal(store.skipMissed(missed.id, slot, now), false, "the slot is gone");
});

test("a run that only waited for its busy session ends when the next slot is due, and the new slot is admitted", (t) => {
  isolated(t);
  const job = create(INPUT);
  const slot = job.nextAt;
  const { run, lease } = admit(job.id, slot, slot);
  assert.equal(store.recordRunWaiting(run.id, lease, slot + MINUTE), true);
  assert.equal(store.listRuns(job.id)[0].waiting, true);
  const next = slot + 5 * MINUTE;
  assert.equal(admit(job.id, next, next).kind, "admitted");
  assert.deepEqual(states(job.id), ["starting:", "failed:Its session was busy"]);
  assert.equal(store.listRuns(job.id)[1].notify, undefined, "the public run shape carries no notification bookkeeping");
  assert.deepEqual(store.pendingNotifications().map((row) => `${row.job_id}:${row.result}`), [`${job.id}:Its session was busy`], "a failed end is told");
});

test("the lease: a live one is respected by the other server, one 90 s old is taken over, and only its holder's writes land", (t) => {
  const { other, otherServer } = isolated(t);
  const job = create(INPUT);
  const { run } = admit(job.id, job.nextAt, job.nextAt);
  const claimedAt = T0;
  const b = otherServer(`return store.claimRun(${JSON.stringify(run.id)}, ${claimedAt});`);
  assert.ok(b, "server B claims the free run");
  assert.equal(store.claimRun(run.id, claimedAt + store.LEASE_MS - 1), null, "A cannot take B's live lease");
  assert.equal(store.renewLease(run.id, { id: "stale" }, claimedAt), false);
  assert.equal(store.recordRunSession(run.id, { id: "stale" }, "s1", 0, claimedAt), false);
  assert.deepEqual(store.claimableRuns(claimedAt + store.LEASE_MS - 1), [], "not claimable while live");
  const a = store.claimRun(run.id, claimedAt + store.LEASE_MS + 1);
  assert.ok(a, "A takes the run over once the lease is 90 s old");
  assert.notEqual(a.id, b.id);
  const row = other().prepare("SELECT lease_id, lease_at, session_id FROM job_runs WHERE id = ?");
  assert.deepEqual(row.get(run.id), { lease_id: a.id, lease_at: claimedAt + store.LEASE_MS + 1, session_id: null });
  assert.equal(store.recordRunSession(run.id, b, "s9", 0, claimedAt + store.LEASE_MS), false, "B's lease is stale after the take-over");
  assert.equal(store.recordRunSession(run.id, a, "s1", 0, claimedAt + store.LEASE_MS + 1), true, "A writes the session before anything is sent");
  assert.deepEqual(row.get(run.id), { lease_id: a.id, lease_at: claimedAt + store.LEASE_MS + 1, session_id: "s1" });
  assert.equal(store.renewLease(run.id, a, claimedAt + store.LEASE_MS + 16_000), true, "renewed on the look");
  assert.equal(store.renewLease(run.id, a, claimedAt + 2 * store.LEASE_MS + 16_001), true, "still A's: the renewals keep it live");
  assert.deepEqual(store.claimableRuns(claimedAt + 2 * store.LEASE_MS + 16_001), []);
  // A lease made by a clock set back since blocks nothing; one by a clock up to LEASE_MS ahead is respected.
  const later = create({ ...INPUT, name: "later" }, T0 + DAY);
  const { run: second } = admit(later.id, later.nextAt, later.nextAt);
  other().prepare("UPDATE job_runs SET lease_id = 'ahead', lease_at = ? WHERE id = ?").run(T0 + DAY + store.LEASE_MS, second.id);
  assert.equal(store.claimRun(second.id, T0 + DAY), null);
  assert.ok(store.claimRun(second.id, T0 + DAY + 2 * store.LEASE_MS + 1), "free once it is 90 s old by our clock");
  other().prepare("UPDATE job_runs SET lease_id = 'back', lease_at = ? WHERE id = ?").run(T0 + 10 * DAY, second.id);
  assert.ok(store.claimRun(second.id, T0 + DAY), "taken over at once");
});

test("progress and end are written under the lease; begun turns the run running; an ended run takes no more writes", (t) => {
  isolated(t);
  const job = create(INPUT);
  const { run, lease } = admit(job.id, job.nextAt, job.nextAt);
  const now = job.nextAt + MINUTE;
  assert.equal(store.recordRunSession(run.id, lease, "s1", 0.42, now), true);
  assert.equal(store.recordRunProgress(run.id, lease, { begun: false, begunAt: null, waiting: false, waitedMs: 0, quietSince: null }, now + 15_000), true);
  assert.equal(store.listRuns(job.id)[0].state, "starting");
  assert.equal(store.recordRunProgress(run.id, lease, { begun: true, begunAt: now, waiting: true, waitedMs: 15_000, quietSince: null }, now + 30_000), true);
  assert.deepEqual(store.listRuns(job.id)[0], {
    id: run.id, jobId: job.id, slotAt: job.nextAt, startedAt: job.nextAt, endedAt: null, state: "running", late: false, manual: false,
    begun: true, waiting: true, unchanged: false, stopped: false, result: null, sessionId: "s1", hostId: "local", cost: null,
  });
  assert.equal(store.getRun(run.id).begun_at, now, "begun_at is set once");
  store.recordRunProgress(run.id, lease, { begun: true, begunAt: now + 30_000, waiting: false, waitedMs: 0, quietSince: now + 30_000 }, now + 45_000);
  const after = store.getRun(run.id);
  assert.equal(after.begun_at, now);
  assert.equal(after.waiting, 0);
  assert.equal(after.waited_ms, 15_000);
  assert.equal(after.quiet_since, now + 30_000);
  const end = { state: "worked", result: "All good.", answer: "Result: All good.", unchanged: false, cost: 1.5, notify: true };
  assert.equal(store.endRun(run.id, { id: "stale" }, end, now + 60_000), false);
  assert.equal(store.endRun(run.id, lease, end, now + 60_000), true);
  assert.equal(store.endRun(run.id, lease, end, now + 61_000), false, "ended once");
  assert.equal(store.renewLease(run.id, lease, now + 61_000), false, "nothing to hold any more");
  assert.equal(store.recordRunProgress(run.id, lease, { begun: true, begunAt: now, waiting: false, waitedMs: 0, quietSince: null }, now + 61_000), false);
  const ended = store.getRun(run.id);
  assert.equal(ended.state, "worked");
  assert.equal(ended.ended_at, now + 60_000);
  assert.equal(ended.answer, "Result: All good.");
  assert.equal(ended.cost, 1.5);
  assert.equal(ended.lease_id, null);
  assert.equal(ended.notify, 1);
  assert.deepEqual(store.lastRun(job.id)?.id, run.id);
  assert.deepEqual(store.lastWorkedAnswer(job.id), { answer: "Result: All good.", endedAt: now + 60_000 });
  assert.equal(store.activeRun(job.id), undefined);
});

test("the notification claim is once, across two connections", (t) => {
  const { otherServer } = isolated(t);
  const job = create(INPUT);
  const { run, lease } = admit(job.id, job.nextAt, job.nextAt);
  store.endRun(run.id, lease, { state: "failed", result: "Failed: it broke.", notify: true }, job.nextAt + MINUTE);
  const quiet = create({ ...INPUT, name: "quiet" }, T0);
  const quietRun = admit(quiet.id, quiet.nextAt, quiet.nextAt);
  store.endRun(quietRun.run.id, quietRun.lease, { state: "failed", result: "Failed: silent.", notify: false }, quiet.nextAt + MINUTE);
  assert.deepEqual(store.pendingNotifications().map((row) => row.id), [run.id], "only the end that is to be told");
  assert.equal(otherServer(`return store.claimNotification(${JSON.stringify(run.id)}, ${T0});`), true, "the notifier claims it");
  assert.equal(store.claimNotification(run.id, T0 + MINUTE), false, "and nobody else does, 60 s later or not");
  assert.deepEqual(store.pendingNotifications(), []);
});

test("run now admits a run at the current time whatever the job's pause or next slot, and is refused while one is active", (t) => {
  isolated(t);
  const paused = create({ ...INPUT, name: "paused" });
  store.setJobPaused(paused.id, true, T0);
  const done = create({ ...INPUT, name: "done", schedule: { kind: "once", at: T0 + MINUTE } });
  store.skipMissed(done.id, T0 + MINUTE, T0 + HOUR);
  for (const job of [paused, done]) {
    const now = T0 + 2 * HOUR;
    const result = store.admitManualRun(job.id, now);
    assert.equal(result.kind, "run");
    assert.equal(result.run.manual, true);
    assert.equal(result.run.slotAt, now);
    assert.equal(result.run.state, "starting");
    assert.equal(store.getJob(job.id).nextAt, null, "next_at is untouched: still paused, still done");
    assert.deepEqual(store.admitManualRun(job.id, now + 1), { kind: "running" });
    assert.ok(store.claimableRuns(now).some((row) => row.id === result.run.id), "free for the next pass");
    assert.equal(store.requestStop(job.id, now + 2), "requested");
    assert.equal(store.requestStop(job.id, now + 3), "not_running", "asked once");
    assert.equal(store.getRun(result.run.id).stop_at, now + 2);
    const lease = store.claimRun(result.run.id, now + 3);
    assert.ok(lease, "the server that will stop it takes it");
    assert.equal(store.endRun(result.run.id, lease, { state: "failed", result: "Stopped by you.", notify: false }, now + 3), true);
    assert.deepEqual(store.pendingNotifications(), [], "a run the user stopped tells nothing");
  }
  assert.deepEqual(store.admitManualRun("none", T0), { kind: "not_found" });
  assert.equal(store.requestStop("none", T0), "not_found");
});

test("pause keeps the active run and drops nextAt; resume computes the first slot from now; delete is refused while a run is active", (t) => {
  isolated(t);
  const job = create(INPUT);
  const { run, lease } = admit(job.id, job.nextAt, job.nextAt);
  const paused = store.setJobPaused(job.id, true, T0 + MINUTE);
  assert.equal(paused.paused, true);
  assert.equal(paused.nextAt, null);
  assert.equal(store.deleteJob(job.id), "running", "an active run keeps the job");
  assert.equal(store.getRun(run.id).state, "starting", "pause keeps the run going");
  assert.equal(store.setJobPaused(job.id, true, T0 + 2 * MINUTE).updatedAt, T0 + MINUTE, "pausing again changes nothing");
  const resumedAt = T0 + 3 * MINUTE + 20_000;
  const resumed = store.setJobPaused(job.id, false, resumedAt);
  assert.equal(resumed.paused, false);
  assert.equal(resumed.nextAt, T0 + 5 * MINUTE, "the first slot after now (the anchor is the creation), nothing caught up");
  store.endRun(run.id, lease, { state: "failed", result: "Failed: x." }, T0 + 4 * MINUTE);
  assert.equal(store.deleteJob(job.id), "deleted");
  assert.deepEqual(store.listRuns(job.id), []);
  assert.equal(store.getJob(job.id), undefined);
  assert.equal(store.deleteJob(job.id), "not_found");
});

test("editing keeps nextAt unless the schedule, the zone or the once time changed; a paused job gets none", (t) => {
  isolated(t);
  const job = create(DAILY);
  const renamed = store.updateJob(job.id, { ...DAILY, name: "Renamed", prompt: "Other." }, T0 + MINUTE);
  assert.equal(renamed.name, "Renamed");
  assert.equal(renamed.nextAt, job.nextAt, "a rename keeps the next run");
  assert.equal(renamed.anchorAt, T0);
  const later = store.updateJob(job.id, { ...DAILY, name: "Renamed", prompt: "Other.", schedule: { kind: "days", days: [1, 3, 5], time: "09:00" } }, T0 + MINUTE);
  assert.equal(new Date(later.nextAt).toISOString(), "2026-09-23T09:00:00.000Z", "a changed time is computed again");
  assert.equal(later.anchorAt, T0 + MINUTE, "with a new anchor");
  const zoned = store.updateJob(job.id, { ...DAILY, name: "Renamed", prompt: "Other.", schedule: { kind: "days", days: [1, 3, 5], time: "09:00" }, timeZone: "Asia/Kolkata" }, T0 + MINUTE);
  assert.equal(new Date(zoned.nextAt).toISOString(), "2026-09-23T03:30:00.000Z", "a changed zone too");
  const every = create(INPUT);
  const kept = store.updateJob(every.id, { ...INPUT, where: "same", model: { provider: "p", modelId: "m" }, thinkingLevel: "high" }, T0 + 30_000);
  assert.equal(kept.nextAt, every.nextAt);
  assert.equal(kept.where, "same");
  assert.deepEqual(kept.model, { provider: "p", modelId: "m" });
  assert.equal(kept.thinkingLevel, "high");
  store.setJobPaused(every.id, true, T0 + MINUTE);
  const edited = store.updateJob(every.id, { ...INPUT, schedule: { kind: "every", minutes: 30 } }, T0 + MINUTE);
  assert.equal(edited.nextAt, null, "a paused job stays without a next run");
  store.setJobPaused(every.id, false, T0 + MINUTE);
  assert.equal(store.getJob(every.id).nextAt, T0 + MINUTE + 30 * MINUTE, "from the new anchor");
  const once = create({ ...INPUT, name: "once", schedule: { kind: "once", at: T0 + MINUTE } });
  store.skipMissed(once.id, T0 + MINUTE, T0 + HOUR);
  assert.equal(store.updateJob(once.id, { ...INPUT, name: "once more", schedule: { kind: "once", at: T0 + MINUTE } }, T0 + HOUR).nextAt, null, "a finished job can be renamed");
  // Another folder or computer leaves the job's own session behind: the next run starts a new one there.
  const moving = create({ ...INPUT, where: "same" });
  store.setJobSession(moving.id, "s1");
  assert.equal(store.updateJob(moving.id, { ...INPUT, where: "same", name: "Renamed" }, T0 + MINUTE).sameSessionId, "s1", "kept otherwise");
  assert.equal(store.updateJob(moving.id, { ...INPUT, where: "same", cwd: "/elsewhere" }, T0 + MINUTE).sameSessionId, null, "another folder");
  store.setJobSession(moving.id, "s1");
  assert.equal(store.updateJob(moving.id, { ...INPUT, where: "same", cwd: "/elsewhere", hostId: "other" }, T0 + MINUTE).sameSessionId, null, "another computer");
  assert.equal(store.updateJob("none", INPUT, T0), undefined);
});

test("a job keeps the newest 50 runs of its own", (t) => {
  const { other } = isolated(t);
  const job = create(INPUT);
  const otherJob = create({ ...INPUT, name: "other" }, T0);
  const insert = other().prepare("INSERT INTO job_runs (id, job_id, slot_at, started_at, ended_at, state, host_id) VALUES (?, ?, ?, ?, ?, 'worked', 'local')");
  for (let n = 1; n <= 60; n++) insert.run(`old-${job.id}-${n}`, job.id, T0 - n * MINUTE, T0 - n * MINUTE, T0);
  insert.run("other-run", otherJob.id, T0, T0, T0);
  assert.equal(store.listRuns(job.id).length, 60, "nothing prunes before the next run");
  admit(job.id, job.nextAt, job.nextAt);
  const runs = store.listRuns(job.id);
  assert.equal(runs.length, 50);
  assert.equal(runs[0].state, "starting", "the active run is kept");
  assert.equal(runs.at(-1).slotAt, T0 - 49 * MINUTE, "the newest 49 ended ones");
  assert.equal(store.listRuns(otherJob.id).length, 1, "another job's runs are not counted");
});

test("a session move carries the runs' sessions and the job's own session", (t) => {
  const { path } = isolated(t);
  store.renameSessionJobs("old", "new");
  assert.equal(existsSync(path), false, "a move in an agent dir without jobs creates no store");
  const job = create({ ...INPUT, where: "same" });
  const { run, lease } = admit(job.id, job.nextAt, job.nextAt);
  store.recordRunSession(run.id, lease, "old", 0, T0);
  const other = create({ ...INPUT, where: "same", name: "other" });
  const otherRun = admit(other.id, other.nextAt, other.nextAt);
  store.recordRunSession(otherRun.run.id, otherRun.lease, "other", 0, T0);
  let changes = 0;
  store.onJobStoreChange(() => { changes++; });
  store.setJobSession(job.id, "old");
  store.setJobSession(other.id, "other");
  assert.equal(changes, 2);
  store.setJobSession(job.id, "old");
  assert.equal(changes, 2, "the same session again changes nothing");
  store.renameSessionJobs("old", "new");
  assert.equal(changes, 3);
  assert.equal(store.getRun(run.id).session_id, "new");
  assert.equal(store.listRuns(job.id)[0].sessionId, "new");
  assert.equal(store.getRun(otherRun.run.id).session_id, "other", "another session's run stays");
  assert.equal(store.getJob(job.id).sameSessionId, "new");
  assert.equal(store.getJob(other.id).sameSessionId, "other");
  store.setJobSession(job.id, null);
  assert.equal(store.getJob(job.id).sameSessionId, null, "a session proven gone is forgotten");
  assert.equal(store.listRuns(job.id)[0].sessionId, "new", "the old runs keep theirs");
});

test("jobRunMutesSession: from the moment the session is the run's until a minute after its end", (t) => {
  isolated(t);
  const job = create({ ...INPUT, where: "same" });
  const { run, lease } = admit(job.id, job.nextAt, job.nextAt);
  assert.equal(store.jobRunMutesSession("s1", T0), false, "a waiting run names no session: the user's own turn is not muted");
  store.recordRunSession(run.id, lease, "s1", 0, T0);
  // The session's completion frame can come before the look that marks the run begun: muted from the session id on.
  assert.equal(store.jobRunMutesSession("s1", T0), true, "muted before the run is marked begun");
  store.recordRunProgress(run.id, lease, { begun: true, begunAt: T0, waiting: false, waitedMs: 0, quietSince: null }, T0);
  assert.equal(store.jobRunMutesSession("s1", T0 + MINUTE), true);
  store.endRun(run.id, lease, { state: "worked", result: "Result: done." }, T0 + 2 * MINUTE);
  assert.equal(store.jobRunMutesSession("s1", T0 + 3 * MINUTE - 1), true, "within the last 60 s");
  assert.equal(store.jobRunMutesSession("s1", T0 + 3 * MINUTE), false);
  assert.equal(store.jobRunMutesSession("s2", T0), false, "another session");
  // A run that began and ended between two looks is marked begun by its end, so the mute after the end holds.
  const next = store.getJob(job.id).nextAt;
  const { run: quick, lease: quickLease } = admit(job.id, next, next);
  assert.ok(quickLease);
  store.recordRunSession(quick.id, quickLease, "s1", 0, next);
  store.endRun(quick.id, quickLease, { state: "worked", result: "Result: quick.", begunAt: next + 1000 }, next + MINUTE);
  assert.equal(store.getRun(quick.id).begun, 1);
  assert.equal(store.getRun(quick.id).begun_at, next + 1000);
  assert.equal(store.jobRunMutesSession("s1", next + MINUTE + 30_000), true, "within the last 60 s");
  assert.equal(store.jobRunMutesSession("s1", next + 2 * MINUTE), false);
});

test("jobRunMutesSession without a store mutes nothing and creates none", (t) => {
  const { path } = isolated(t);
  assert.equal(store.jobRunMutesSession("s1", T0), false, "no file, no run: the session's own notifications sound");
  assert.equal(existsSync(path), false);
});

test("jobRunMutesSession never throws on a store that cannot be opened", (t) => {
  const { path } = isolated(t);
  mkdirSync(path, { recursive: true });
  const warned = [];
  const warn = console.warn;
  console.warn = (line) => warned.push(String(line));
  t.after(() => { console.warn = warn; });
  assert.equal(store.jobRunMutesSession("s1", T0), false);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /jobs: the runs of s1 could not be read/);
});

test("every change a page can see reaches the listener; a lease, a progress write and a notification claim do not", (t) => {
  const { other } = isolated(t);
  let changes = 0;
  const detach = store.onJobStoreChange(() => { changes++; });
  t.after(detach);
  const job = create(INPUT);
  assert.equal(changes, 1);
  store.updateJob(job.id, INPUT, T0);
  assert.equal(changes, 2);
  store.setJobPaused(job.id, true, T0);
  assert.equal(changes, 3);
  store.setJobPaused(job.id, true, T0);
  assert.equal(changes, 3, "nothing changed, nothing announced");
  store.setJobPaused(job.id, false, T0);
  assert.equal(changes, 4);
  const { run, lease } = admit(job.id, job.nextAt, job.nextAt);
  assert.equal(changes, 5);
  store.renewLease(run.id, lease, T0);
  store.recordRunWaiting(run.id, lease, T0);
  assert.equal(changes, 5);
  store.requestStop(job.id, T0);
  assert.equal(changes, 6);
  store.endRun(run.id, lease, { state: "failed", result: "Stopped by you.", notify: false }, T0);
  assert.equal(changes, 7);
  store.claimNotification(run.id, T0);
  assert.equal(changes, 7);
  assert.deepEqual(admit(job.id, job.nextAt, job.nextAt), { kind: "taken" }, "the job is on a later slot now");
  assert.equal(changes, 7);
  // A failing listener is logged and does not stop the others.
  store.onJobStoreChange(() => { throw new Error("boom"); });
  let others = 0;
  store.onJobStoreChange(() => { others++; });
  create({ ...INPUT, name: "another" }, T0);
  assert.equal(others, 1);
  // The version moves only when another connection writes.
  const before = store.storeVersion();
  create({ ...INPUT, name: "own" }, T0);
  assert.deepEqual(store.storeVersion(), before);
  other().prepare("INSERT INTO jobs (id, name, prompt, schedule, time_zone, place, host_id, cwd, tells, catch_up, created_at, updated_at, anchor_at) VALUES ('other', 'j', 'p', '{}', 'UTC', 'new', 'local', '/w', 'never', 0, 1, 1, 0)").run();
  const after = store.storeVersion();
  assert.equal(after.db, before.db);
  assert.notEqual(after.version, before.version);
});
