import { randomUUID } from "node:crypto";
import { existsSync } from "fs";
import { join } from "path";
import { Database } from "bun:sqlite";
import { getAgentDir } from "../omp/paths";
import { openSharedSqlite } from "../shared-sqlite";
import { nextRunAt } from "./schedule";
import { MAX_JOBS, type Job, type JobInput, type JobRun, type JobRunState } from "./types";

/**
 * Server-only store of the scheduled jobs and their runs: `<agent dir>/omp-web/jobs.sqlite`.
 * Every omp-web sharing the agent directory shares it, so a due slot is admitted in one transaction, a run is held by a
 * lease its server renews on every look and any server takes over once it is LEASE_MS old, and an end tells once.
 * Reading never creates the file: listing or moving in an agent dir without jobs leaves none behind.
 */

/** A lease this old is free: the server that made it stopped looking, so another (or this one after a restart) takes the run over. */
export const LEASE_MS = 90_000;
export const KEEP_RUNS = 50;
/** The final answer a run keeps for the next `changed` prompt. */
export const MAX_ANSWER_CHARS = 2000;
/** A run that could not begin within this long ends failed (its own session stayed busy, or its host stayed away). */
export const START_MAX_MS = 60 * 60_000;

const ACTIVE = "('starting', 'running')";
const ENDED = "('worked', 'failed', 'skipped')";

export interface Lease {
  id: string;
}

/** What the end of a run stores. */
export interface RunEnd {
  state: "worked" | "failed" | "skipped";
  result: string;
  answer?: string | null;
  unchanged?: boolean;
  cost?: number | null;
  notify?: boolean;
  /** The run's message's timestamp, when the look that ended the run saw it begin: marked so here too. */
  begunAt?: number;
}

/** What one look learned about a run's progress. */
export interface RunProgress {
  begun: boolean;
  /** Set once, when the run's message is first seen in the transcript. */
  begunAt: number | null;
  /** The session waits for the user's answer: the run's clock stands still meanwhile. */
  waiting: boolean;
  /** How much this look adds to the waited time. */
  waitedMs: number;
  /** When the session was first seen quiet (settled or gone) without an answer; null while it is not. */
  quietSince: number | null;
}

declare global {
  var __ompJobStore: { path: string; db: Database } | undefined;
  var __ompJobStoreListeners: Set<() => void> | undefined;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, schedule TEXT NOT NULL, time_zone TEXT NOT NULL, place TEXT NOT NULL, host_id TEXT NOT NULL, cwd TEXT NOT NULL, model TEXT, thinking_level TEXT, tells TEXT NOT NULL, catch_up INTEGER NOT NULL, max_minutes INTEGER, max_cost REAL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, paused INTEGER NOT NULL DEFAULT 0, anchor_at INTEGER NOT NULL, next_at INTEGER, same_session_id TEXT);
CREATE TABLE IF NOT EXISTS job_runs (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, slot_at INTEGER NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, state TEXT NOT NULL, late INTEGER NOT NULL DEFAULT 0, manual INTEGER NOT NULL DEFAULT 0, begun INTEGER NOT NULL DEFAULT 0, begun_at INTEGER, waiting INTEGER NOT NULL DEFAULT 0, waited_ms INTEGER NOT NULL DEFAULT 0, unchanged INTEGER NOT NULL DEFAULT 0, result TEXT, answer TEXT, session_id TEXT, host_id TEXT NOT NULL, cost REAL, cost_before REAL, lease_id TEXT, lease_at INTEGER, quiet_since INTEGER, stop_at INTEGER, notify INTEGER NOT NULL DEFAULT 0, notified_at INTEGER, looked_at INTEGER, UNIQUE (job_id, slot_at, manual));
CREATE INDEX IF NOT EXISTS job_runs_job ON job_runs (job_id, slot_at);
CREATE INDEX IF NOT EXISTS job_runs_session ON job_runs (session_id, begun_at);
`;

function transaction<T>(db: Database, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

const storeDir = (): string => join(getAgentDir(), "omp-web");
const storePath = (): string => join(storeDir(), "jobs.sqlite");

/** The store for the current agent directory; reopened when PI_CODING_AGENT_DIR changes. */
function db(): Database {
  const dir = storeDir();
  const path = storePath();
  const cached = globalThis.__ompJobStore;
  if (cached?.path === path) return cached.db;
  const database = openSharedSqlite(dir, path, { ownerOnly: true });
  try {
    transaction(database, () => database.exec(SCHEMA));
  } catch (error) {
    database.close(true);
    throw error;
  }
  // Only a working store replaces the cached one; a failed open leaves it usable.
  closeJobStore();
  globalThis.__ompJobStore = { path, db: database };
  return database;
}

/** The store only if this agent directory has one: a read must not create (and on Windows hold open) a store nobody made a job in. */
function existingDb(): Database | undefined {
  const path = storePath();
  return globalThis.__ompJobStore?.path === path || existsSync(path) ? db() : undefined;
}

/** Closes the cached store. `close(true)` finalizes the statements still alive: without it the file stays open until GC, and Windows keeps it locked. */
export function closeJobStore(): void {
  globalThis.__ompJobStore?.db.close(true);
  globalThis.__ompJobStore = undefined;
}

interface JobRow {
  id: string;
  name: string;
  prompt: string;
  schedule: string;
  time_zone: string;
  place: "new" | "same";
  host_id: string;
  cwd: string;
  model: string | null;
  thinking_level: string | null;
  tells: Job["tells"];
  catch_up: number;
  max_minutes: number | null;
  max_cost: number | null;
  created_at: number;
  updated_at: number;
  paused: number;
  anchor_at: number;
  next_at: number | null;
  same_session_id: string | null;
}

/** A run with all the runner works from: its lease and bookkeeping, and its job's limits and `tells` as they are now. */
export interface JobRunRow {
  id: string;
  job_id: string;
  job_name: string;
  job_cwd: string;
  slot_at: number;
  started_at: number;
  ended_at: number | null;
  state: JobRunState;
  late: number;
  manual: number;
  begun: number;
  begun_at: number | null;
  waiting: number;
  waited_ms: number;
  unchanged: number;
  result: string | null;
  answer: string | null;
  session_id: string | null;
  host_id: string;
  cost: number | null;
  cost_before: number | null;
  lease_id: string | null;
  lease_at: number | null;
  quiet_since: number | null;
  stop_at: number | null;
  notify: number;
  notified_at: number | null;
  looked_at: number | null;
  max_minutes: number | null;
  max_cost: number | null;
  tells: Job["tells"];
}

const JOB_COLUMNS = "id, name, prompt, schedule, time_zone, place, host_id, cwd, model, thinking_level, tells, catch_up, max_minutes, max_cost, created_at, updated_at, paused, anchor_at, next_at, same_session_id";
const RUN_COLUMNS = "r.id, r.job_id, j.name AS job_name, j.cwd AS job_cwd, r.slot_at, r.started_at, r.ended_at, r.state, r.late, r.manual, r.begun, r.begun_at, r.waiting, r.waited_ms, r.unchanged, r.result, r.answer, r.session_id, r.host_id, r.cost, r.cost_before, r.lease_id, r.lease_at, r.quiet_since, r.stop_at, r.notify, r.notified_at, r.looked_at, j.max_minutes, j.max_cost, j.tells";
const FROM_RUNS = " FROM job_runs r JOIN jobs j ON j.id = r.job_id";
/** Newest first; the other two keep the order stable when runs share a slot. */
const NEWEST_FIRST = " ORDER BY r.slot_at DESC, r.manual DESC, r.rowid DESC";

const toJob = (row: JobRow): Job => ({
  id: row.id,
  name: row.name,
  prompt: row.prompt,
  schedule: JSON.parse(row.schedule) as Job["schedule"],
  timeZone: row.time_zone,
  where: row.place,
  hostId: row.host_id,
  cwd: row.cwd,
  ...(row.model === null ? {} : { model: JSON.parse(row.model) as { provider: string; modelId: string } }),
  ...(row.thinking_level === null ? {} : { thinkingLevel: row.thinking_level }),
  tells: row.tells,
  catchUp: row.catch_up === 1,
  maxMinutes: row.max_minutes,
  maxCost: row.max_cost,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  paused: row.paused === 1,
  anchorAt: row.anchor_at,
  nextAt: row.next_at,
  sameSessionId: row.same_session_id,
});

const toRun = (row: JobRunRow): JobRun => ({
  id: row.id,
  jobId: row.job_id,
  slotAt: row.slot_at,
  startedAt: row.started_at,
  endedAt: row.ended_at,
  state: row.state,
  late: row.late === 1,
  manual: row.manual === 1,
  begun: row.begun === 1,
  waiting: row.waiting === 1,
  unchanged: row.unchanged === 1,
  stopped: row.state === "failed" && row.stop_at !== null,
  result: row.result,
  sessionId: row.session_id,
  hostId: row.host_id,
  cost: row.cost,
});

const jobRow = (d: Database, id: string): JobRow | null => d.prepare<JobRow, [string]>(`SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ?`).get(id);
const runRow = (d: Database, id: string): JobRunRow | null => d.prepare<JobRunRow, [string]>(`SELECT ${RUN_COLUMNS}${FROM_RUNS} WHERE r.id = ?`).get(id);

/** Whether an end is told, by the job's `tells`. A run the user stopped, and a skipped one, tell nothing. */
export const notifyFor = (tells: Job["tells"], state: JobRunState, unchanged: boolean, stopped: boolean): boolean =>
  !stopped && state !== "skipped" && (tells === "always" || (tells === "failed" && state === "failed") || (tells === "changed" && (state === "failed" || !unchanged)));

const listeners = (): Set<() => void> => (globalThis.__ompJobStoreListeners ??= new Set());

/** Called after every change a page can see (a job saved, paused, resumed or deleted, a run admitted, ended or stopped). */
export function onJobStoreChange(listener: () => void): () => void {
  const set = listeners();
  set.add(listener);
  return () => { set.delete(listener); };
}

function changed(): void {
  for (const listener of listeners()) {
    try {
      listener();
    } catch (error) {
      console.warn(`[omp-web] jobs: a change listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * A lease nobody holds: none, older than LEASE_MS, or made by a clock that has since been set back by more than LEASE_MS.
 * A server whose clock reads a little ahead of ours still holds its live lease, so the cut is at `now + LEASE_MS`, not `now`.
 * Bind `(now - LEASE_MS, now + LEASE_MS)`. `LEASE_FREE` is for the joined reads, `LEASE_FREE_OWN` for writes on `job_runs` alone.
 */
const LEASE_FREE = "(r.lease_at IS NULL OR r.lease_at < ? OR r.lease_at > ?)";
const LEASE_FREE_OWN = "(lease_at IS NULL OR lease_at < ? OR lease_at > ?)";
const leaseFree = (now: number): [number, number] => [now - LEASE_MS, now + LEASE_MS];
/** What a write to a run this server holds carries: only its lease acts on a run that is still active. */
const HELD = " AND lease_id = ? AND state IN " + ACTIVE;

function pruneRuns(d: Database, jobId: string): void {
  d.prepare(`DELETE FROM job_runs WHERE job_id = ? AND state IN ${ENDED} AND id NOT IN (SELECT id FROM job_runs WHERE job_id = ? ORDER BY slot_at DESC, manual DESC, rowid DESC LIMIT ${KEEP_RUNS})`).run(jobId, jobId);
}

function endRow(d: Database, id: string, now: number, end: RunEnd): boolean {
  // A run that began and ended between two looks is marked begun here, so the minute of mute after its end holds.
  return d.prepare(`UPDATE job_runs SET state = ?, ended_at = ?, result = ?, answer = ?, unchanged = ?, cost = ?, notify = ?, begun = CASE WHEN ? IS NULL THEN begun ELSE 1 END, begun_at = COALESCE(begun_at, ?), lease_id = NULL, lease_at = NULL, quiet_since = NULL WHERE id = ? AND state IN ${ACTIVE}`)
    .run(end.state, now, end.result, end.answer ?? null, end.unchanged === true ? 1 : 0, end.cost ?? null, end.notify === true ? 1 : 0, end.begunAt ?? null, end.begunAt ?? null, id).changes === 1;
}

export function getJob(id: string): Job | undefined {
  const row = existingDb()?.prepare<JobRow, [string]>(`SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ?`).get(id);
  return row ? toJob(row) : undefined;
}

export function listJobs(): Job[] {
  return (existingDb()?.prepare<JobRow, []>(`SELECT ${JOB_COLUMNS} FROM jobs ORDER BY created_at, rowid`).all() ?? []).map(toJob);
}

export function createJob(input: JobInput, now: number): { kind: "created"; job: Job } | { kind: "limit" } {
  const d = db();
  const result = transaction(d, (): { kind: "created"; job: Job } | { kind: "limit" } => {
    if ((d.prepare<{ count: number }, []>("SELECT COUNT(*) AS count FROM jobs").get()!.count) >= MAX_JOBS) return { kind: "limit" };
    const row: JobRow = {
      id: randomUUID(), name: input.name, prompt: input.prompt, schedule: JSON.stringify(input.schedule), time_zone: input.timeZone, place: input.where,
      host_id: input.hostId, cwd: input.cwd, model: input.model === undefined ? null : JSON.stringify(input.model), thinking_level: input.thinkingLevel ?? null,
      tells: input.tells, catch_up: input.catchUp ? 1 : 0, max_minutes: input.maxMinutes, max_cost: input.maxCost,
      created_at: now, updated_at: now, paused: 0, anchor_at: now, next_at: nextRunAt(input.schedule, input.timeZone, now, now), same_session_id: null,
    };
    d.prepare(`INSERT INTO jobs (${JOB_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.name, row.prompt, row.schedule, row.time_zone, row.place, row.host_id, row.cwd, row.model, row.thinking_level, row.tells, row.catch_up,
      row.max_minutes, row.max_cost, row.created_at, row.updated_at, row.paused, row.anchor_at, row.next_at, row.same_session_id,
    );
    return { kind: "created", job: toJob(row) };
  });
  if (result.kind === "created") changed();
  return result;
}

/** The job's whole input. `next_at` is computed again only when the schedule, the zone or the once time changed (from now, with a new anchor). */
export function updateJob(id: string, input: JobInput, now: number): Job | undefined {
  const d = db();
  const updated = transaction(d, (): Job | undefined => {
    const row = jobRow(d, id);
    if (!row) return undefined;
    const rescheduled = row.schedule !== JSON.stringify(input.schedule) || row.time_zone !== input.timeZone;
    if (rescheduled) row.anchor_at = now;
    if (row.paused === 1) row.next_at = null;
    else if (rescheduled) row.next_at = nextRunAt(input.schedule, input.timeZone, now, row.anchor_at);
    // The job's own session lives in its folder on its computer: another one means the next run starts a new session.
    const moved = row.host_id !== input.hostId || row.cwd !== input.cwd;
    Object.assign(row, {
      name: input.name, prompt: input.prompt, schedule: JSON.stringify(input.schedule), time_zone: input.timeZone, place: input.where,
      host_id: input.hostId, cwd: input.cwd, model: input.model === undefined ? null : JSON.stringify(input.model), thinking_level: input.thinkingLevel ?? null,
      tells: input.tells, catch_up: input.catchUp ? 1 : 0, max_minutes: input.maxMinutes, max_cost: input.maxCost, updated_at: now,
      same_session_id: input.where === "new" || moved ? null : row.same_session_id,
    });
    d.prepare("UPDATE jobs SET name = ?, prompt = ?, schedule = ?, time_zone = ?, place = ?, host_id = ?, cwd = ?, model = ?, thinking_level = ?, tells = ?, catch_up = ?, max_minutes = ?, max_cost = ?, updated_at = ?, anchor_at = ?, next_at = ?, same_session_id = ? WHERE id = ?").run(
      row.name, row.prompt, row.schedule, row.time_zone, row.place, row.host_id, row.cwd, row.model, row.thinking_level, row.tells, row.catch_up, row.max_minutes, row.max_cost,
      row.updated_at, row.anchor_at, row.next_at, row.same_session_id, row.id,
    );
    return toJob(row);
  });
  if (updated) changed();
  return updated;
}

/** Pausing keeps an active run going; `nextAt` is null while paused and, on resume, the first slot from now (nothing is caught up). */
export function setJobPaused(id: string, paused: boolean, now: number): Job | undefined {
  const d = db();
  let touched = false;
  const updated = transaction(d, (): Job | undefined => {
    const row = jobRow(d, id);
    if (!row) return undefined;
    if ((row.paused === 1) === paused) return toJob(row);
    touched = true;
    row.paused = paused ? 1 : 0;
    row.next_at = paused ? null : nextRunAt(JSON.parse(row.schedule) as Job["schedule"], row.time_zone, now, row.anchor_at);
    row.updated_at = now;
    d.prepare("UPDATE jobs SET paused = ?, next_at = ?, updated_at = ? WHERE id = ?").run(row.paused, row.next_at, row.updated_at, row.id);
    return toJob(row);
  });
  if (touched) changed();
  return updated;
}

/** Refused while one of its runs is active; removes the runs' rows, never their sessions. */
export function deleteJob(id: string): "deleted" | "running" | "not_found" {
  const d = existingDb();
  if (!d) return "not_found";
  const result = transaction(d, (): "deleted" | "running" | "not_found" => {
    if (!jobRow(d, id)) return "not_found";
    if (d.prepare<{ id: string }, [string]>(`SELECT id FROM job_runs WHERE job_id = ? AND state IN ${ACTIVE} LIMIT 1`).get(id)) return "running";
    d.prepare("DELETE FROM job_runs WHERE job_id = ?").run(id);
    d.prepare("DELETE FROM jobs WHERE id = ?").run(id);
    return "deleted";
  });
  if (result === "deleted") changed();
  return result;
}

/** The session a `same` job's runs prompt: written once a run started it, null once it is proven gone (the next run starts another). With `job`
 * (the copy a run started from), only while the job still names that computer, folder and place: edited meanwhile, the old session stays behind. */
export function setJobSession(jobId: string, sessionId: string | null, job?: Pick<Job, "hostId" | "cwd" | "where">): void {
  const written = job === undefined
    ? db().prepare("UPDATE jobs SET same_session_id = ? WHERE id = ? AND same_session_id IS NOT ?").run(sessionId, jobId, sessionId).changes
    : db().prepare("UPDATE jobs SET same_session_id = ? WHERE id = ? AND same_session_id IS NOT ? AND host_id = ? AND cwd = ? AND place = ?").run(sessionId, jobId, sessionId, job.hostId, job.cwd, job.where).changes;
  if (written > 0) changed();
}

/** The job's runs, newest first. */
export function listRuns(jobId: string): JobRun[] {
  return (existingDb()?.prepare<JobRunRow, [string]>(`SELECT ${RUN_COLUMNS}${FROM_RUNS} WHERE r.job_id = ?${NEWEST_FIRST}`).all(jobId) ?? []).map(toRun);
}

export function activeRun(jobId: string): JobRun | undefined {
  const row = existingDb()?.prepare<JobRunRow, [string]>(`SELECT ${RUN_COLUMNS}${FROM_RUNS} WHERE r.job_id = ? AND r.state IN ${ACTIVE}${NEWEST_FIRST}`).get(jobId);
  return row ? toRun(row) : undefined;
}

/** The newest run that ended. */
export function lastRun(jobId: string): JobRun | undefined {
  const row = existingDb()?.prepare<JobRunRow, [string]>(`SELECT ${RUN_COLUMNS}${FROM_RUNS} WHERE r.job_id = ? AND r.state IN ${ENDED}${NEWEST_FIRST}`).get(jobId);
  return row ? toRun(row) : undefined;
}

/** The newest worked run's final answer and end, for the next `changed` prompt; undefined when none worked or none kept an answer. */
export function lastWorkedAnswer(jobId: string): { answer: string; endedAt: number } | undefined {
  const row = existingDb()?.prepare<{ answer: string; ended_at: number }, [string]>(`SELECT r.answer, r.ended_at${FROM_RUNS} WHERE r.job_id = ? AND r.state = 'worked' AND r.answer IS NOT NULL${NEWEST_FIRST}`).get(jobId);
  return row ? { answer: row.answer, endedAt: row.ended_at } : undefined;
}

/** The jobs whose slot is due: `nextAt` is set and not in the future, soonest first. */
export function dueJobs(now: number): Job[] {
  return (existingDb()?.prepare<JobRow, [number]>(`SELECT ${JOB_COLUMNS} FROM jobs WHERE next_at IS NOT NULL AND next_at <= ? ORDER BY next_at, created_at, rowid`).all(now) ?? []).map(toJob);
}

/** Epoch ms of the next slot after `now`, or null when no job has one. */
export function nextDueAt(now: number): number | null {
  return existingDb()?.prepare<{ next: number | null }, [number]>("SELECT MIN(next_at) AS next FROM jobs WHERE next_at > ?").get(now)?.next ?? null;
}

/** The newest active run of `jobId`, with its job's limits and `tells`. */
const activeRow = (d: Database, jobId: string): JobRunRow | null => d.prepare<JobRunRow, [string]>(`SELECT ${RUN_COLUMNS}${FROM_RUNS} WHERE r.job_id = ? AND r.state IN ${ACTIVE}${NEWEST_FIRST}`).get(jobId);

/**
 * The due slot `slotAt`, in one transaction: the job must still be on that slot and not paused, so a second server finds the slot
 * gone. The run gets this server's lease and the job its next slot after `now`. A run of the job still active takes the slot
 * instead: it is recorded skipped, unless it only waited for its busy session, which ends now that the next slot is due.
 */
export function admitRun(jobId: string, slotAt: number, late: boolean, now: number): { kind: "admitted"; run: JobRunRow; lease: Lease } | { kind: "skipped" } | { kind: "taken" } {
  const d = db();
  const result = transaction(d, (): { kind: "admitted"; run: JobRunRow; lease: Lease } | { kind: "skipped" } | { kind: "taken" } => {
    const job = jobRow(d, jobId);
    if (!job || job.paused === 1 || job.next_at !== slotAt) return { kind: "taken" };
    const next = nextRunAt(JSON.parse(job.schedule) as Job["schedule"], job.time_zone, now, job.anchor_at);
    const active = activeRow(d, jobId);
    const id = randomUUID();
    if (active) {
      if (active.state === "starting" && active.begun === 0 && active.waiting === 1) {
        endRow(d, active.id, now, { state: "failed", result: "Its session was busy", notify: notifyFor(active.tells, "failed", false, false) });
      } else {
        d.prepare("INSERT INTO job_runs (id, job_id, slot_at, started_at, ended_at, state, late, result, host_id) VALUES (?, ?, ?, ?, ?, 'skipped', ?, ?, ?)")
          .run(id, jobId, slotAt, now, now, late ? 1 : 0, "The run before it was still going", job.host_id);
        d.prepare("UPDATE jobs SET next_at = ? WHERE id = ?").run(next, jobId);
        pruneRuns(d, jobId);
        return { kind: "skipped" };
      }
    }
    const lease: Lease = { id: randomUUID() };
    d.prepare("INSERT INTO job_runs (id, job_id, slot_at, started_at, state, late, host_id, lease_id, lease_at, looked_at) VALUES (?, ?, ?, ?, 'starting', ?, ?, ?, ?, ?)")
      .run(id, jobId, slotAt, now, late ? 1 : 0, job.host_id, lease.id, now, now);
    d.prepare("UPDATE jobs SET next_at = ? WHERE id = ?").run(next, jobId);
    pruneRuns(d, jobId);
    return { kind: "admitted", run: runRow(d, id)!, lease };
  });
  if (result.kind !== "taken") changed();
  return result;
}

/** One skipped run for a slot that will not run: more than five minutes late and not caught up ("ompweb was off", however many were
 * missed), or a computer that is no longer linked. Either way the next slot is the first after now. */
export function skipMissed(jobId: string, slotAt: number, now: number, { late = true, result = "ompweb was off" } = {}): boolean {
  const d = db();
  const skipped = transaction(d, () => {
    const job = jobRow(d, jobId);
    if (!job || job.paused === 1 || job.next_at !== slotAt) return false;
    d.prepare("INSERT INTO job_runs (id, job_id, slot_at, started_at, ended_at, state, late, result, host_id) VALUES (?, ?, ?, ?, ?, 'skipped', ?, ?, ?)")
      .run(randomUUID(), jobId, slotAt, now, now, late ? 1 : 0, result, job.host_id);
    d.prepare("UPDATE jobs SET next_at = ? WHERE id = ?").run(nextRunAt(JSON.parse(job.schedule) as Job["schedule"], job.time_zone, now, job.anchor_at), jobId);
    pruneRuns(d, jobId);
    return true;
  });
  if (skipped) changed();
  return skipped;
}

/** "Run now": a run at the current time, whatever the job's pause or next slot; refused while one is active. Unleased: the next pass takes it. */
export function admitManualRun(jobId: string, now: number): { kind: "run"; run: JobRun } | { kind: "running" } | { kind: "not_found" } {
  const d = existingDb();
  if (!d) return { kind: "not_found" };
  const result = transaction(d, (): { kind: "run"; run: JobRun } | { kind: "running" } | { kind: "not_found" } => {
    const job = jobRow(d, jobId);
    if (!job) return { kind: "not_found" };
    if (activeRow(d, jobId)) return { kind: "running" };
    const id = randomUUID();
    d.prepare("INSERT INTO job_runs (id, job_id, slot_at, started_at, state, manual, host_id) VALUES (?, ?, ?, ?, 'starting', 1, ?)").run(id, jobId, now, now, job.host_id);
    pruneRuns(d, jobId);
    return { kind: "run", run: toRun(runRow(d, id)!) };
  });
  if (result.kind === "run") changed();
  return result;
}

/** The active runs nobody holds a live lease on: this server's after a restart, or another's that stopped looking. */
export function claimableRuns(now: number): JobRunRow[] {
  return (existingDb()?.prepare<JobRunRow, [number, number]>(`SELECT ${RUN_COLUMNS}${FROM_RUNS} WHERE r.state IN ${ACTIVE} AND ${LEASE_FREE}${NEWEST_FIRST}`).all(...leaseFree(now)) ?? []);
}

/** Takes the run for this server; null when another server holds a live lease. Only the holder's lease acts on the run. */
export function claimRun(id: string, now: number): Lease | null {
  const lease: Lease = { id: randomUUID() };
  return db().prepare(`UPDATE job_runs SET lease_id = ?, lease_at = ? WHERE id = ? AND state IN ${ACTIVE} AND ${LEASE_FREE_OWN}`).run(lease.id, now, id, ...leaseFree(now)).changes === 1 ? lease : null;
}

/** Held a further LEASE_MS from `now`; false when the lease no longer holds the run (ended, or taken over). */
export function renewLease(id: string, lease: Lease, now: number): boolean {
  return db().prepare(`UPDATE job_runs SET lease_at = ? WHERE id = ?${HELD}`).run(now, id, lease.id).changes === 1;
}

export function getRun(id: string): JobRunRow | null {
  return existingDb()?.prepare<JobRunRow, [string]>(`SELECT ${RUN_COLUMNS}${FROM_RUNS} WHERE r.id = ?`).get(id) ?? null;
}

/** The session the run prompts, written before anything is sent to it; `costBefore` is the session's usage total just before (null:
 * unknown, so no cost limit applies). */
export function recordRunSession(id: string, lease: Lease, sessionId: string, costBefore: number | null, now: number): boolean {
  return db().prepare(`UPDATE job_runs SET session_id = ?, cost_before = ?, waiting = 0, looked_at = ? WHERE id = ?${HELD}`).run(sessionId, costBefore, now, id, lease.id).changes === 1;
}

export function recordRunWaiting(id: string, lease: Lease, now: number): boolean {
  return db().prepare(`UPDATE job_runs SET waiting = 1, looked_at = ? WHERE id = ?${HELD}`).run(now, id, lease.id).changes === 1;
}

/** One look's progress; false when the lease no longer holds the run. Begun makes the run `running`. */
export function recordRunProgress(id: string, lease: Lease, progress: RunProgress, now: number): boolean {
  return db().prepare(`UPDATE job_runs SET begun = ?, begun_at = COALESCE(begun_at, ?), waiting = ?, waited_ms = waited_ms + ?, quiet_since = ?, state = CASE WHEN ? = 1 THEN 'running' ELSE state END, looked_at = ? WHERE id = ?${HELD}`)
    .run(progress.begun ? 1 : 0, progress.begunAt, progress.waiting ? 1 : 0, progress.waitedMs, progress.quietSince, progress.begun ? 1 : 0, now, id, lease.id).changes === 1;
}

/** Ends the run this server holds; false when its lease no longer holds it. */
export function endRun(id: string, lease: Lease, end: RunEnd, now: number): boolean {
  const d = db();
  const ended = transaction(d, () => {
    const row = runRow(d, id);
    return row !== null && row.lease_id === lease.id && endRow(d, id, now, end);
  });
  if (ended) changed();
  return ended;
}

/** The user pressed Stop: the server holding the run removes the prompt or aborts the session on its next look. */
export function requestStop(jobId: string, now: number): "requested" | "not_running" | "not_found" {
  const d = existingDb();
  if (!d) return "not_found";
  const result = transaction(d, (): "requested" | "not_running" | "not_found" => {
    if (!jobRow(d, jobId)) return "not_found";
    return d.prepare(`UPDATE job_runs SET stop_at = ? WHERE job_id = ? AND state IN ${ACTIVE} AND stop_at IS NULL`).run(now, jobId).changes > 0 ? "requested" : "not_running";
  });
  if (result === "requested") changed();
  return result;
}

/** A run whose end is to be told; its host's notifier (or anyone 60 s later) claims it with `claimNotification`. */
export function pendingNotifications(): JobRunRow[] {
  return (existingDb()?.prepare<JobRunRow, []>(`SELECT ${RUN_COLUMNS}${FROM_RUNS} WHERE r.notify = 1 AND r.notified_at IS NULL${NEWEST_FIRST}`).all() ?? []);
}

export function claimNotification(id: string, now: number): boolean {
  return existingDb()?.prepare("UPDATE job_runs SET notified_at = ? WHERE id = ? AND notify = 1 AND notified_at IS NULL").run(now, id).changes === 1;
}

/** A session move: the runs' sessions and the job's own session follow. */
export function renameSessionJobs(from: string, to: string): void {
  if (from === to) return;
  const d = existingDb();
  if (!d) return;
  let moved = false;
  transaction(d, () => {
    moved = d.prepare("UPDATE job_runs SET session_id = ? WHERE session_id = ?").run(to, from).changes > 0;
    if (d.prepare("UPDATE jobs SET same_session_id = ? WHERE same_session_id = ?").run(to, from).changes > 0) moved = true;
  });
  if (moved) changed();
}

/** Whether a job run has this session and is active, or ended within the last minute: the session's own completion and error
 * notifications are silent meanwhile (lib/rpc-manager.ts). The id is written only once the session was found ready for the prompt, so
 * the user's own earlier turn is never muted. Never throws, never creates the store. */
export function jobRunMutesSession(sessionId: string, now: number): boolean {
  try {
    const row = existingDb()?.prepare<{ id: string }, [string, number]>("SELECT id FROM job_runs WHERE session_id = ? AND (ended_at IS NULL OR ended_at > ?) LIMIT 1").get(sessionId, now - 60_000);
    return row != null;
  } catch (error) {
    console.warn(`[omp-web] jobs: the runs of ${sessionId} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** The store's connection and `PRAGMA data_version`, which moves only when another connection wrote: the runner compares it
 * to see another server's changes. Undefined without a store. */
export function storeVersion(): { db: Database; version: number } | undefined {
  const d = existingDb();
  if (!d) return undefined;
  return { db: d, version: d.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? 0 };
}
