import type { SessionInfo } from "./types";

// ============================================================================
// Worker sessions — pure helpers shared by the server registry
// (lib/session-worker-registry.ts) and the sidebar.
//
// A worker session is one an orchestrator started with an order for a
// dispatched worker: Orca's own sessions, or the slices an agent that
// coordinates other agents hands out. They flood the list, so the sidebar
// folds them into one Workers row. The list already carries each session's
// first message, so an order is recognised from it on every host's daemon,
// old or new; a user's mark (stored beside the pins, by session id) overrides
// the detection either way.
// ============================================================================

/** What the user marked a session: `worker` folds it whatever its first message says, `not-worker` keeps it listed. */
export type SessionWorkerMark = "worker" | "not-worker";

export interface SessionWorkerMarks {
  /** Session ids marked as workers, in the order they were marked. */
  workers: readonly string[];
  /** Session ids marked as not workers. */
  notWorkers: readonly string[];
}

export const NO_WORKER_MARKS: Readonly<SessionWorkerMarks> = { workers: [], notWorkers: [] };

/** Parse the mark file; missing, corrupt, or foreign-shaped input yields no
 *  marks. Non-string and blank ids are dropped and duplicates collapse to
 *  their first position. */
export function parseSessionWorkerMarks(raw: string): SessionWorkerMarks {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { workers: [], notWorkers: [] };
  }
  if (!parsed || typeof parsed !== "object") return { workers: [], notWorkers: [] };
  const { workers, notWorkers } = parsed as { workers?: unknown; notWorkers?: unknown };
  return { workers: parseIdList(workers), notWorkers: parseIdList(notWorkers) };
}

function parseIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** True when both lists hold the same ids in the same order. */
export function sessionWorkerMarksEqual(a: Readonly<SessionWorkerMarks>, b: Readonly<SessionWorkerMarks>): boolean {
  return a.workers.length === b.workers.length && a.notWorkers.length === b.notWorkers.length
    && a.workers.every((id, index) => id === b.workers[index])
    && a.notWorkers.every((id, index) => id === b.notWorkers[index]);
}

/** The marks after marking `id`: a mark replaces the session's other mark.
 *  Returns the same object when nothing changes, so callers can skip a write. */
export function withSessionWorkerMarked(marks: Readonly<SessionWorkerMarks>, id: string, mark: SessionWorkerMark): SessionWorkerMarks {
  const list = mark === "worker" ? "workers" : "notWorkers";
  const other = mark === "worker" ? "notWorkers" : "workers";
  const had = marks[list].includes(id);
  const replaced = marks[other].includes(id);
  if (had && !replaced) return marks as SessionWorkerMarks;
  return {
    ...marks,
    [list]: had ? marks[list] : [...marks[list], id],
    ...(replaced ? { [other]: marks[other].filter((marked) => marked !== id) } : {}),
  };
}

/** The marks with both marks of each id dropped (the session is gone, or its mark is being undone). */
export function withSessionWorkersUnmarked(marks: Readonly<SessionWorkerMarks>, ids: Iterable<string>): SessionWorkerMarks {
  const gone = new Set(ids);
  const workers = marks.workers.filter((id) => !gone.has(id));
  const notWorkers = marks.notWorkers.filter((id) => !gone.has(id));
  if (workers.length === marks.workers.length && notWorkers.length === marks.notWorkers.length) return marks as SessionWorkerMarks;
  return { workers, notWorkers };
}

/** Undo one optimistic mark: give `id` back the mark it had in `before`
 *  (none, worker or not-worker), leaving every other session as marked
 *  meanwhile. */
export function restoreSessionWorkerMark(current: Readonly<SessionWorkerMarks>, before: Readonly<SessionWorkerMarks>, id: string): SessionWorkerMarks {
  const was: SessionWorkerMark | null = before.workers.includes(id) ? "worker" : before.notWorkers.includes(id) ? "not-worker" : null;
  const is: SessionWorkerMark | null = current.workers.includes(id) ? "worker" : current.notWorkers.includes(id) ? "not-worker" : null;
  if (was === is) return current as SessionWorkerMarks;
  const next = withSessionWorkersUnmarked(current, [id]);
  return was === null ? next : withSessionWorkerMarked(next, id, was);
}

// ----------------------------------------------------------------------------
// Detection
// ----------------------------------------------------------------------------

/** An orchestrator's order is wrapped in the file it was read from (or an attachment). */
const ORDER_WRAPPER = /^(?:<file\b[^<>\n]*>|<attachment>)\s*/i;
/** The opener of Orca's own dispatch prompt, with or without its first sentence. */
const ORCA_DISPATCH_OPEN = /^You are (?:working inside Orca, a multi-agent IDE\. You are a |a )?dispatched worker\b/;
/** "... and do what it says, start to finish." */
const HANDOFF_ORDER = /\bdo what [^.,;]{1,80}? says,? start to finish\b/i;
/** The coordinator reads the worker's report: `Another agent, "Main", reads your report file when you are done.` */
const REPORT_BACK = /\breads your (?:\S+ )?report file when you are done\b/i;
/** `Read tmp/orca/<file> ...` */
const OPEN_READ_ORDER = /^Read\s+`?tmp\/orca\//i;
/** `You work in `<repo>`... Read `tmp/orca/<file>`...` (or the coordinator reads the report back). */
const OPEN_WORK_ORDER = /^You work\b.{0,200}?(?:\bRead\b.{0,40}?`?tmp\/orca\/|\breads your (?:\S+ )?report file when you are done\b)/i;
/** `You continue <slice> ... written by another agent. Read, in this order: `tmp/orca/<file>`...` */
const OPEN_CONTINUE_ORDER = /^You continue\b.{0,240}?(?:\bRead\b.{0,60}?`?tmp\/orca\/|\bwritten by another agent\b|\breads your (?:\S+ )?report file when you are done\b)/i;
/** Other role openings that hand over an order file at once: `Review tmp/orca/<file> ...` / `You are the reviewer for slice B. Read `tmp/orca/<file>` ...`. */
const OPEN_OTHER_ORDER = /^(?:Review|Implement|Fix|Complete)\b.{0,20}?`?tmp\/orca\/|^You are\b.{0,80}?\bRead\b.{0,40}?`?tmp\/orca\//i;

/** True when a session's first message OPENS as an orchestrator's order to a
 *  worker: Orca's own dispatch prompt, or an instruction that opens like one
 *  the coordinating agent writes (`Read tmp/orca/<file> ... and do what it
 *  says`, `You work in `<repo>`` + an order file, `You continue <slice> ...`)
 *  and carries a worker's handoff (an order file, the report the coordinator
 *  reads back, work another agent wrote). The order must come first (after a
 *  `<file>` or `<attachment>` wrapper): a chat that mentions Orca, pastes a
 *  prompt or quotes an order after its own words is not a worker. */
export function looksLikeWorkerOrder(firstMessage: string): boolean {
  let text = firstMessage.trim();
  for (;;) {
    const stripped = text.replace(ORDER_WRAPPER, "");
    if (stripped === text) break;
    text = stripped;
  }
  text = text.replace(/\s+/g, " ");
  if (!text) return false;
  if (ORCA_DISPATCH_OPEN.test(text)) return true;
  const handoff = HANDOFF_ORDER.test(text) || REPORT_BACK.test(text);
  if (OPEN_READ_ORDER.test(text)) return handoff;
  if (OPEN_WORK_ORDER.test(text) || OPEN_CONTINUE_ORDER.test(text)) return true;
  return OPEN_OTHER_ORDER.test(text) && handoff;
}

// ----------------------------------------------------------------------------
// Grouping
// ----------------------------------------------------------------------------

/** Whether a session is a worker: the user's mark decides, else its first message. */
export function sessionIsWorker(session: Pick<SessionInfo, "id" | "firstMessage">, marks: Readonly<SessionWorkerMarks>): boolean {
  if (marks.notWorkers.includes(session.id)) return false;
  if (marks.workers.includes(session.id)) return true;
  return looksLikeWorkerOrder(session.firstMessage);
}

/** Ids of the worker sessions among `sessions`. */
export function workerSessionIds(sessions: readonly SessionInfo[], marks: Readonly<SessionWorkerMarks>): Set<string> {
  const ids = new Set<string>();
  for (const session of sessions) {
    if (sessionIsWorker(session, marks)) ids.add(session.id);
  }
  return ids;
}

/** A conversation omp moved to a new session id keeps its mark in place
 *  (like pins in `lib/session-pin-registry.ts`); an id already marked wins
 *  over the moved one. Returns the same object when nothing changes. */
export function withSessionWorkerMarksMoved(marks: Readonly<SessionWorkerMarks>, from: string, to: string): SessionWorkerMarks {
  if (from === to || (!marks.workers.includes(from) && !marks.notWorkers.includes(from))) return marks as SessionWorkerMarks;
  if (marks.workers.includes(to) || marks.notWorkers.includes(to)) return withSessionWorkersUnmarked(marks, [from]);
  return {
    workers: marks.workers.map((id) => (id === from ? to : id)),
    notWorkers: marks.notWorkers.map((id) => (id === from ? to : id)),
  };
}

/** Split sessions into the Workers row's and the rest (input order kept). A
 *  worker in `keepIds` stays listed whatever it is: one waiting for the
 *  user's answer must stay in view. */
export function partitionWorkerSessions(
  sessions: readonly SessionInfo[],
  workerIds: ReadonlySet<string>,
  keepIds: ReadonlySet<string>,
): { workers: SessionInfo[]; rest: SessionInfo[] } {
  if (workerIds.size === 0) return { workers: [], rest: [...sessions] };
  const workers: SessionInfo[] = [];
  const rest: SessionInfo[] = [];
  for (const session of sessions) {
    (workerIds.has(session.id) && !keepIds.has(session.id) ? workers : rest).push(session);
  }
  return { workers, rest };
}
