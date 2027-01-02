import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dir = mkdtempSync(join(tmpdir(), "omp-jobs-route-"));
const folder = mkdtempSync(join(tmpdir(), "omp-jobs-route-folder-"));
const secret = mkdtempSync(join(tmpdir(), "omp-jobs-route-secret-"));
const previousDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = dir;

const store = await import("./store.ts");
const jobsRoute = await import("../../app/api/jobs/route.ts");
const jobRoute = await import("../../app/api/jobs/[id]/route.ts");
const lock = await import("../session-lock.ts");
const { closeHostLink } = await import("../hosts/hub.ts");
const { linkLocalDaemon } = await import("../hosts/link-driver.test-helper.mjs");
const { requestOwner } = await import("../web-auth.ts");
const { workspaceMarkKeys } = await import("../workspace-mark.ts");
const { addWakeup, closeWakeupStore } = await import("../wakeups/store.ts");
// The local host answers through a linked daemon end, as the web server has; its session ops run on the temp agent dir.
globalThis.__ompHostLists = undefined;
await linkLocalDaemon();

const SESSION = "00000000-0000-4000-8000-0000000000aa";
const OTHER = "00000000-0000-4000-8000-0000000000bb";
const INPUT = {
  name: "Morning brief", prompt: "Summarize the inbox.", schedule: { kind: "every", minutes: 30 }, timeZone: "UTC", where: "new",
  hostId: "local", cwd: folder, tells: "always", catchUp: false, maxMinutes: 30, maxCost: 2,
};

const request = (browser, path, init = {}) => new Request(`http://localhost${path}`, {
  ...init, headers: { cookie: `omp_web_session=${browser}`, ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...(init.headers ?? {}) },
});
const post = (browser, path, body) => request(browser, path, { method: "POST", body: JSON.stringify(body) });
const ctx = (id) => ({ params: Promise.resolve({ id }) });
const answer = async (response) => { const r = await response; return { status: r.status, body: await r.json() }; };
const ownerOf = (browser) => requestOwner(request(browser, "/api/lock"));
const create = async (extra = {}) => (await answer(jobsRoute.POST(post("alice", "/api/jobs", { ...INPUT, ...extra })))).body.job;
const setTools = (enabled) => writeFileSync(join(dir, "omp-web-settings.json"), JSON.stringify({ agentToolsEnabled: enabled }), "utf8");

test.after(() => {
  store.closeJobStore();
  closeWakeupStore();
  closeHostLink("local");
  globalThis.__ompHostLists = undefined;
  if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousDir;
  rmSync(dir, { recursive: true, force: true });
  rmSync(folder, { recursive: true, force: true });
  rmSync(secret, { recursive: true, force: true });
});

test("a job is created, listed, read, edited, run by hand, paused, resumed and deleted", async () => {
  setTools(true);
  const listed = await answer(jobsRoute.GET(request("alice", "/api/jobs")));
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body, { jobs: [], wakeups: [], wakeupsPaused: false, serverTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, now: listed.body.now });
  assert.equal(typeof listed.body.now, "number");

  const created = await answer(jobsRoute.POST(post("alice", "/api/jobs", INPUT)));
  assert.equal(created.status, 200);
  const job = created.body.job;
  assert.deepEqual(job, { ...INPUT, id: job.id, createdAt: job.createdAt, updatedAt: job.createdAt, paused: false, anchorAt: job.createdAt, nextAt: job.createdAt + 30 * 60_000, sameSessionId: null });
  assert.ok(Math.abs(job.createdAt - Date.now()) < 5_000);

  const overview = (await answer(jobsRoute.GET(request("alice", "/api/jobs")))).body;
  assert.deepEqual(overview.jobs, [{ ...job, lastRun: null, activeRun: null }]);
  assert.equal(overview.wakeups.length, 0);

  const read = await answer(jobRoute.GET(request("alice", `/api/jobs/${job.id}`), ctx(job.id)));
  assert.deepEqual(read.body, { job, runs: [] });

  // Run now: a run at once, whatever the schedule; refused while one is active.
  const run = await answer(jobRoute.POST(post("alice", `/api/jobs/${job.id}`, { action: "run" }), ctx(job.id)));
  assert.equal(run.status, 200);
  const active = store.activeRun(job.id);
  assert.ok(active);
  assert.equal(active.manual, true);
  assert.equal(active.slotAt, active.startedAt);
  assert.deepEqual((await answer(jobRoute.POST(post("alice", `/api/jobs/${job.id}`, { action: "run" }), ctx(job.id)))), { status: 409, body: { error: "The job is running.", code: "job_running" } });
  assert.deepEqual((await answer(jobsRoute.GET(request("alice", "/api/jobs")))).body.jobs[0].activeRun, active);
  assert.deepEqual((await answer(jobRoute.GET(request("alice", `/api/jobs/${job.id}`), ctx(job.id)))).body.runs, [active], "newest first");
  assert.equal((await answer(jobRoute.DELETE(request("alice", `/api/jobs/${job.id}`, { method: "DELETE" }), ctx(job.id)))).status, 409, "not deleted while running");

  // Stop: the runner ends the run on its next look.
  assert.equal((await answer(jobRoute.POST(post("alice", `/api/jobs/${job.id}`, { action: "stop" }), ctx(job.id)))).body.job.id, job.id);
  assert.equal(store.getRun(active.id).stop_at !== null, true);

  // Pause keeps the run, resume computes the next slot from now.
  const paused = (await answer(jobRoute.POST(post("alice", `/api/jobs/${job.id}`, { action: "pause" }), ctx(job.id)))).body.job;
  assert.equal(paused.paused, true);
  assert.equal(paused.nextAt, null);
  assert.equal(store.activeRun(job.id).id, active.id, "pause keeps the active run going");
  const resumed = (await answer(jobRoute.POST(post("alice", `/api/jobs/${job.id}`, { action: "resume" }), ctx(job.id)))).body.job;
  assert.equal(resumed.paused, false);
  assert.ok(resumed.nextAt > Date.now());

  // Edit: the whole input; a new schedule starts from now.
  const edited = await answer(jobRoute.PATCH(request("alice", `/api/jobs/${job.id}`, { method: "PATCH", body: JSON.stringify({ ...INPUT, name: "Evening brief", schedule: { kind: "days", days: [1, 3, 5], time: "08:00" } }) }), ctx(job.id)));
  assert.equal(edited.status, 200);
  assert.equal(edited.body.job.name, "Evening brief");
  assert.deepEqual(edited.body.job.schedule, { kind: "days", days: [1, 3, 5], time: "08:00" });
  assert.equal(edited.body.job.anchorAt, edited.body.job.updatedAt, "a changed schedule gets a new anchor");
  assert.equal(edited.body.job.id, job.id);

  // Once the run is gone the job can be deleted, with its runs.
  store.endRun(active.id, store.claimRun(active.id, Date.now()), { state: "failed", result: "Stopped by you", notify: false }, Date.now());
  assert.deepEqual(await answer(jobRoute.DELETE(request("alice", `/api/jobs/${job.id}`, { method: "DELETE" }), ctx(job.id))), { status: 200, body: { ok: true } });
  assert.equal(store.getJob(job.id), undefined);
  assert.deepEqual(store.listRuns(job.id), []);
  assert.equal(store.getJob(job.id), undefined, "the store file stays for the other jobs");
});

test("validation: a bad field, a missing folder or computer, a bad action, and a missing job", async () => {
  const bad = async (extra) => answer(jobsRoute.POST(post("alice", "/api/jobs", { ...INPUT, ...extra })));
  assert.deepEqual(await bad({ name: "  " }), { status: 400, body: { error: "Name is required.", code: "invalid_job", field: "name" } });
  assert.equal((await bad({ prompt: "x".repeat(20_001) })).body.field, "prompt");
  assert.equal((await bad({ schedule: { kind: "once", at: Date.now() - 1000 } })).body.field, "schedule");
  assert.equal((await bad({ timeZone: "Mars/Olympus" })).body.field, "timeZone");
  assert.equal((await bad({ tells: "sometimes" })).body.field, "tells");
  assert.equal((await bad({ maxMinutes: 0 })).body.field, "maxMinutes");
  assert.deepEqual((await bad({ cwd: join(folder, "missing") })).body, { error: `Directory does not exist: ${join(folder, "missing")}`, code: "invalid_job", field: "cwd" });
  assert.deepEqual((await bad({ hostId: "nowhere" })).body, { error: "Choose a host.", code: "invalid_job", field: "hostId" });
  assert.equal((await answer(jobsRoute.POST(request("alice", "/api/jobs", { method: "POST", body: "{not json" })))).body.code, "invalid_json");
  assert.equal((await answer(jobsRoute.POST(post("alice", "/api/jobs", "a string")))).body.field, "name");
  assert.deepEqual(await answer(jobRoute.GET(request("alice", "/api/jobs/none"), ctx("none"))), { status: 404, body: { error: "That job no longer exists.", code: "job_not_found" } });
  assert.equal((await answer(jobRoute.PATCH(request("alice", "/api/jobs/none", { method: "PATCH", body: JSON.stringify(INPUT) }), ctx("none")))).status, 404);
  assert.equal((await answer(jobRoute.DELETE(request("alice", "/api/jobs/none", { method: "DELETE" }), ctx("none")))).status, 404);
  assert.equal((await answer(jobRoute.POST(post("alice", "/api/jobs/none", { action: "run" }), ctx("none")))).status, 404);
  const job = await create();
  assert.deepEqual(await answer(jobRoute.POST(post("alice", `/api/jobs/${job.id}`, { action: "fly" }), ctx(job.id))), { status: 400, body: { error: "The action must be run, stop, pause or resume.", code: "invalid_job_action" } });
  assert.equal((await answer(jobRoute.POST(post("alice", `/api/jobs/${job.id}`, { action: "stop" }), ctx(job.id)))).body.code, "job_not_running");
  assert.equal((await answer(jobRoute.PATCH(post("alice", `/api/jobs/${job.id}`, { ...INPUT, where: "sometimes" }), ctx(job.id)))).body.field, "where");
  // A finished "once" job keeps its past time when only its name changes.
  const once = await create({ schedule: { kind: "once", at: Date.now() + 60_000 } });
  store.skipMissed(once.id, once.nextAt, once.nextAt + 1);
  assert.equal(store.getJob(once.id).nextAt, null, "done");
  const renamed = await answer(jobRoute.PATCH(post("alice", `/api/jobs/${once.id}`, { ...INPUT, schedule: once.schedule, name: "Renamed" }), ctx(once.id)));
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.job.name, "Renamed");
  assert.equal(renamed.body.job.nextAt, null);
  // At most 100 jobs.
  for (let index = store.listJobs().length; index < 100; index++) store.createJob({ ...INPUT, name: `filler ${index}` }, Date.now());
  const over = await answer(jobsRoute.POST(post("alice", "/api/jobs", INPUT)));
  assert.equal(over.status, 409);
  assert.equal(over.body.code, "job_limit");
});

test("the lock hides a job, its runs and its wake-ups, and refuses a hidden folder", async () => {
  store.closeJobStore();
  closeWakeupStore();
  rmSync(join(dir, "omp-web"), { recursive: true, force: true });
  setTools(true);
  const alice = ownerOf("alice");
  lock.setupPin(alice, "1234");
  lock.setSessionProtected(SESSION, true);
  lock.setWorkspaceProtected(workspaceMarkKeys({ path: secret }), true);
  try {
    // While unlocked everything shows.
    const plain = await create({ where: "same" });
    store.setJobSession(plain.id, SESSION);
    assert.equal((await answer(jobsRoute.GET(request("alice", "/api/jobs")))).body.jobs.length, 1);
    const inSecret = await answer(jobsRoute.POST(post("alice", "/api/jobs", { ...INPUT, cwd: secret })));
    assert.equal(inSecret.status, 200, "a job may be made in the folder before the lock");

    lock.lockOwner(alice);
    // A job whose own session is hidden is hidden; its id answers 423.
    assert.deepEqual((await answer(jobsRoute.GET(request("alice", "/api/jobs")))).body.jobs, []);
    for (const respond of [
      () => jobRoute.GET(request("alice", `/api/jobs/${plain.id}`), ctx(plain.id)),
      () => jobRoute.PATCH(request("alice", `/api/jobs/${plain.id}`, { method: "PATCH", body: JSON.stringify(INPUT) }), ctx(plain.id)),
      () => jobRoute.DELETE(request("alice", `/api/jobs/${plain.id}`, { method: "DELETE" }), ctx(plain.id)),
      () => jobRoute.POST(post("alice", `/api/jobs/${plain.id}`, { action: "run" }), ctx(plain.id)),
    ]) assert.deepEqual(await answer(respond()), { status: 423, body: { error: "This is hidden while the lock is on", code: "session_locked" } });
    // A job in the hidden folder is hidden too, and none can be made or moved there.
    assert.equal((await answer(jobsRoute.POST(post("alice", "/api/jobs", { ...INPUT, cwd: secret })))).status, 423, "creating in a hidden folder");
    const shown = await create();
    assert.equal((await answer(jobRoute.PATCH(post("alice", `/api/jobs/${shown.id}`, { ...INPUT, cwd: secret }), ctx(shown.id)))).status, 423, "moving to a hidden folder");
    assert.equal((await answer(jobsRoute.GET(request("alice", "/api/jobs")))).body.jobs.map((job) => job.id).join(), shown.id, "the job in the open folder still shows");

    // A run whose session is hidden: the job shows without it.
    const { run, lease } = store.admitManualRun(shown.id, Date.now());
    assert.ok(lease === undefined, "a manual run waits for the runner's lease");
    const claimed = store.claimRun(run.id, Date.now());
    store.recordRunSession(run.id, claimed, SESSION, 0, Date.now());
    store.recordRunProgress(run.id, claimed, { begun: true, begunAt: Date.now(), waiting: false, waitedMs: 0, quietSince: null }, Date.now());
    const overview = (await answer(jobsRoute.GET(request("alice", "/api/jobs")))).body;
    assert.deepEqual(overview.jobs, [{ ...store.getJob(shown.id), lastRun: null, activeRun: null }], "the job shows, its hidden run does not");
    assert.deepEqual((await answer(jobRoute.GET(request("alice", `/api/jobs/${shown.id}`), ctx(shown.id)))).body.runs, []);
    store.endRun(run.id, claimed, { state: "worked", result: "Done", notify: false }, Date.now());
    assert.equal((await answer(jobsRoute.GET(request("alice", "/api/jobs")))).body.jobs[0].lastRun, null, "a hidden last run is left out as well");

    // Wake-ups of a hidden session are left out; Agent tools off is still said.
    addWakeup({ sessionId: SESSION, dueAt: Date.now() + 60_000, note: "Hidden note.", advisor: false });
    addWakeup({ sessionId: OTHER, dueAt: Date.now() + 120_000, note: "Visible note.", advisor: false });
    setTools(false);
    const withWakeups = (await answer(jobsRoute.GET(request("alice", "/api/jobs")))).body;
    // Fail closed: a session the lists do not know may be protected through its workspace, so its note stays in.
    assert.deepEqual(withWakeups.wakeups, []);
    assert.equal(withWakeups.wakeupsPaused, true, "counted before hiding");
    setTools(true);
    assert.equal((await answer(jobsRoute.GET(request("alice", "/api/jobs")))).body.wakeupsPaused, false);

    // Unlocked, everything is back.
    lock.unlockOwner(alice, "1234");
    const all = (await answer(jobsRoute.GET(request("alice", "/api/jobs")))).body;
    assert.deepEqual(all.jobs.map((job) => job.id).sort(), [inSecret.body.job.id, plain.id, shown.id].sort());
    assert.equal(all.jobs.find((job) => job.id === shown.id).lastRun.result, "Done");
    assert.deepEqual(all.wakeups.map((wakeup) => [wakeup.sessionId, wakeup.note, wakeup.sessionName, wakeup.hostId]), [[SESSION, "Hidden note.", null, "local"], [OTHER, "Visible note.", null, "local"]]);
    assert.equal((await answer(jobsRoute.POST(post("alice", "/api/jobs", { ...INPUT, cwd: inSecret.body.job.cwd })))).status, 200);
  } finally {
    lock.unlockOwner(alice, "1234");
  }
});
