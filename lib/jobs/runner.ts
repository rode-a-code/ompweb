import { deliveryOf, type Delivery } from "../github/watcher";
import { getHost, isNotifier, onHostHello } from "../hosts/hub";
import { isLinkUp, type Host } from "../hosts/host";
import { HostOpError } from "../hosts/link-protocol";
import { formatJobHeader, type JobMessageOrigin } from "../message-origin";
import type { NotificationEvent } from "../notification-events";
import { publishNotification } from "../notification-hub";
import type { AgentSessionWrapper } from "../rpc-manager";
import { setSessionWorkerMarked } from "../session-worker-registry";
import { isRecord } from "../type-guards";
import type { AgentMessage, AssistantMessage, SessionContext, UserMessage } from "../types";
import { parseJobResult } from "./result";
import {
  admitRun,
  claimNotification,
  claimRun,
  claimableRuns,
  closeJobStore,
  dueJobs,
  endRun,
  getJob,
  getRun,
  lastWorkedAnswer,
  nextDueAt,
  notifyFor,
  onJobStoreChange,
  pendingNotifications,
  recordRunProgress,
  recordRunSession,
  recordRunWaiting,
  renewLease,
  renameSessionJobs,
  setJobSession,
  skipMissed,
  storeVersion,
  LEASE_MS,
  MAX_ANSWER_CHARS,
  START_MAX_MS,
  type JobRunRow,
  type Lease,
  type RunEnd,
  type RunProgress,
} from "./store";
import type { Job } from "./types";

/**
 * Server-only timer behind the scheduled jobs (docs/specs/2027-01-02-scheduled-jobs-design.md): a due slot becomes a run, the run's
 * prompt goes into a session through the message outbox, and the run ends by what the session did. Every omp-web sharing the agent
 * directory shares the store: a run is held by a lease that is renewed on every look, every write is conditional on it, and the end
 * of a run is decided by one pure function of what a look saw, the same live and after a take-over.
 */

/** No tick is ever further away than this: it covers the other server's changes, a changed clock and a machine that slept. */
const CEILING_MS = 60_000;
/** While this server holds a run: each tick looks at it and renews its lease. */
const ACTIVE_MS = 15_000;
/** A due slot whose computer is offline is asked again this soon. */
const RETRY_MS = 30_000;
/** Later than this after its slot, a run is late. */
export const LATE_MS = 5 * 60_000;
/** After an accepted abort, this long for omp to report the session quiet before its process is killed for good. */
export const ABORT_QUIET_MS = 5_000;
/** Held leases are renewed on their own timer, so one slow look never costs the other runs theirs. */
export const LEASE_TICK_MS = 20_000;
/** A begun run whose session stays quiet (settled, or gone) without a finished answer this long fails. */
export const QUIET_MS = 2 * 60_000;
/** After its end, any server may send a run's notification, not only its host's notifier. */
const NOTIFY_ANY_MS = 60_000;
/** Reads of a session's usage until one is complete. */
const MAX_USAGE_READS = 20;
/** The frames that make a run be looked at at once; they only ever make it look. */
const LOOK_FRAMES = new Set(["agent_start", "session_settled", "prompt_error", "process_exit", "agent_end", "select", "confirm", "input", "editor", "askDialog", "ui_end"]);

/** One outbox entry as the runner follows it (lib/message-outbox.ts `outboxEntryState`). */
export interface EntryState {
  state: "held" | "waiting_host" | "delivering" | "failed" | "delivered";
  error: string | null;
  mayHaveBeenSent: boolean;
  /** How a delivered entry was settled: omp's own receipt (`native`), nothing (`none`: the user took it out of the queue), or unproven. */
  settlement: "native" | "none" | "uncorrelated";
}

/** The live child of a run's session, as `liveChild` (lib/outbox-handoff.ts) resolves it: `none` only once every host proves there
 * is no child anywhere; `unknown` while a host is offline, a child is not attached yet or a read failed. */
export type ChildState =
  | { kind: "none" }
  | { kind: "live"; settled: boolean; awaitingInput: boolean }
  | { kind: "unknown" };

/** What the session's transcript says of this run. */
export interface TranscriptFacts {
  begun: boolean;
  /** The run's message timestamp; null when the entry carries none. */
  begunAt: number | null;
  /** The last assistant message after the run's and before the next prompt that is not this run's. */
  answer: { text: string; finished: boolean; stopReason?: string; errorMessage?: string } | null;
  /** Someone else's message after the run's prompt ended the run's part: the transcript's last word ends the run. */
  laterPrompt: boolean;
  /** Someone else's message follows the run's, omp-web's resume prompt excepted: a steer, or their own turn after an unfinished answer. */
  foreign: boolean;
}

/** Everything one look saw; the end of a run is decided from it alone. */
export interface RunFacts {
  run: JobRunRow;
  /** undefined: the outbox could not be read, or the run has begun and the entry no longer matters; null: no entry was added. */
  entry: EntryState | null | undefined;
  child: ChildState;
  /** null: unreadable; "gone": its host has no file for the session. */
  transcript: TranscriptFacts | "gone" | "noFile" | null;
  /** The session's cost now; null when the run has not begun; "unknown" when it cannot be read. */
  cost: number | "unknown" | null;
  now: number;
}

export type RunVerdict =
  | { kind: "go"; progress: RunProgress }
  /** The run ends once its prompt, still held by the outbox, is taken back (the user's Stop, the start limit). */
  | { kind: "unsend"; end: RunEnd }
  /** Abort the session (the run's message is its current turn), then end. */
  | { kind: "abort"; end: RunEnd }
  | { kind: "end"; end: RunEnd };

/** Whether the job's own session can take the prompt now. */
export type SessionReady = "ready" | "busy" | "gone" | "offline" | "unknown";

/** omp's account of the session, as `readSettlement` (lib/rpc-manager.ts) reports it. */
interface Settlement {
  isSettled?: boolean;
  hasPendingAsyncWork?: boolean;
  isStreaming: boolean;
  isCompacting: boolean;
  queuedMessageCount: number;
}

/** The session side of a run, injected so the whole state machine runs without omp. */
export interface JobSessions {
  /** The job's computer. */
  hostState(hostId: string): Promise<"online" | "offline" | "gone">;
  /** Whether the job's own session can take the prompt now: settled and not busy; `gone` once no host has it or it is archived. */
  sessionState(sessionId: string): Promise<SessionReady>;
  /** Starts a new session on the job's computer, in its folder, and names it; nothing else reaches it. */
  startSession(job: Job, name: string): Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>;
  /** Ends a session this server started for a run it no longer holds, before anything was sent to it. */
  endSession(sessionId: string): Promise<void>;
  /** Sets the model and thinking level before the prompt. An error's message fails the run. */
  configure(sessionId: string, job: Job): Promise<void>;
  /** The session's usage total: "unknown" when it cannot be read, 0 for a session without a file yet. Never throws. */
  readCost(sessionId: string): Promise<number | "unknown">;
  /** The prompt through the message outbox, under an entry id stable across servers. */
  send(runId: string, sessionId: string, message: string, origin: JobMessageOrigin): Promise<Delivery>;
  /** Null without an entry; throws when the outbox cannot be read. */
  entryState(entryId: string): Promise<EntryState | null>;
  /** The session's child and transcript as they concern `runId`; never starts omp. The transcript is read only when `needTranscript`
   * (the run not begun, Stop asked, a limit due) or the child is not simply working. */
  look(sessionId: string, runId: string, needTranscript: boolean): Promise<{ child: ChildState; transcript: TranscriptFacts | "gone" | "noFile" | null }>;
  /** Stops the session's current turn; throws when omp refused or could not be asked. */
  abort(sessionId: string): Promise<void>;
  /** Whether omp reports the session quiet within `waitMs` (background work may outlive the aborted turn). */
  quietAfterAbort(sessionId: string, waitMs: number): Promise<boolean>;
  /** Ends the session's omp process for good, on whatever computer it runs; throws when it could not. */
  kill(sessionId: string): Promise<void>;
  /** Takes a held entry back; "dispatched" while it is being written to omp, "gone" when there was nothing to take. */
  outboxRemove(sessionId: string, entryId: string): Promise<"removed" | "dispatched" | "gone">;
  /** The worker mark: the session sits in the sidebar's "Workers" row. */
  markWorker(sessionId: string): void;
  publish(event: NotificationEvent): void;
  isNotifier(hostId: string): boolean;
}

export interface JobDeps {
  now?: () => number;
  /** Runs `fn` after `ms`; the returned function cancels it. */
  schedule?: (fn: () => void, ms: number) => () => void;
  sessions?: JobSessions;
}

interface RunnerState {
  deps: Required<JobDeps>;
  stopped: boolean;
  /** The pass under way, so ticks, pokes and frames join it instead of starting a second. */
  inflight?: Promise<void>;
  /** Something changed while a pass ran: one more pass follows it. */
  wake: boolean;
  /** The runs this server holds a lease on. */
  held: Map<string, Lease>;
  leaseCancel?: () => void;
  /** The sessions of the held runs: a frame of one of them makes it look at once. */
  sessions: Set<string>;
  /** A due slot waited for its computer: the next tick comes sooner. */
  retryDue: boolean;
  cancel?: () => void;
  detach: (() => void)[];
  /** The store as last seen: undefined before the first tick, null while there is no store file. */
  observed?: { db: object; version: number } | null;
}

declare global {
  var __ompJobs: RunnerState | undefined;
}

const warn = (what: string, error: unknown) => console.warn(`[omp-web] jobs: ${what}: ${error instanceof Error ? error.message : String(error)}`);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).trim();

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
      timeZone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** `YYYY-MM-DDTHH:MM:SS±HH:MM` at `at`, on the job's own clock, with the zone's offset at that moment. */
export function zonedIso(timeZone: string, at: number): string {
  const parts: Record<string, string> = {};
  for (const part of formatterFor(timeZone).formatToParts(new Date(at))) parts[part.type] = part.value;
  const wall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  const offset = Math.round((wall - at) / 60_000);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

/** The outbox entry id of a run's prompt: the same on every server, so a repeated add is answered from its receipt. */
export const entryIdOf = (runId: string): string => `job-${runId}`;

/** `<job name> · <date>` for a new session, the job name for the job's own session. */
export function sessionNameFor(job: Job, now: number): string {
  return job.where === "same" ? job.name : `${job.name} · ${zonedIso(job.timeZone, now).slice(0, 10)}`;
}

/** The prompt as the session receives it: omp-web's header, the job's prompt, and for `changed` what the last run reported. */
export function jobMessage(job: Job, run: JobRunRow, last?: { answer: string; endedAt: number }): string {
  const paragraphs = [formatJobHeader(job.name, zonedIso(job.timeZone, run.slot_at)), job.prompt];
  if (job.tells === "changed" && last) paragraphs.push(`Last time (${zonedIso(job.timeZone, last.endedAt)}) you reported:\n${last.answer}`);
  return paragraphs.join("\n\n");
}

export function jobOrigin(job: Job, run: JobRunRow, now: number): JobMessageOrigin {
  return {
    v: 1,
    kind: "job",
    sentAt: new Date(now).toISOString(),
    job: {
      id: job.id,
      runId: run.id,
      name: job.name,
      dueAt: new Date(run.slot_at).toISOString(),
      ...(run.late === 1 ? { late: true } : {}),
      ...(run.manual === 1 ? { manual: true } : {}),
    },
  };
}

const textOf = (message: AssistantMessage): string => message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
/** An assistant message that ends its turn (lib/chat-transcript-plan.ts `isFinalReply`'s rule): no tool call left to run. */
const finishedAnswer = (message: AssistantMessage): boolean => message.stopReason !== "toolUse" && !message.content.some((block) => block.type === "toolCall");

/** What `messages` (the active branch, earlier history included) says of the run: its own user message, by client message id or by
 * origin, and the answer after it up to the next prompt of someone else that ends the run's turn. */
export function transcriptFacts(messages: readonly AgentMessage[], runId: string, resumePrompt = ""): TranscriptFacts {
  const entryId = entryIdOf(runId);
  const ours = (message: UserMessage): boolean => message.clientMessageId === entryId || (message.origin?.kind === "job" && (message.origin as JobMessageOrigin).job.runId === runId);
  const facts: TranscriptFacts = { begun: false, begunAt: null, answer: null, laterPrompt: false, foreign: false };
  let at = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user" && ours(message)) {
      at = index;
      break;
    }
  }
  if (at === -1) return facts;
  facts.begun = true;
  const own = messages[at];
  facts.begunAt = own.role === "user" && typeof own.timestamp === "number" ? own.timestamp : null;
  for (let index = at + 1; index < messages.length; index++) {
    const message = messages[index];
    if (message.role === "user") {
      // Someone else's message while the answer so far is over (finished, errored, aborted) ends the run's part; before that it steers
      // the run's own turn, as omp-web's resume prompt after a restart does, and the answer goes on past it.
      if (!ours(message)) {
        // omp-web's own resume prompt after a restart is nobody's turn.
        if (message.content !== resumePrompt) facts.foreign = true;
        if (facts.answer !== null && (facts.answer.finished || facts.answer.stopReason === "error" || facts.answer.stopReason === "aborted")) {
          facts.laterPrompt = true;
          break;
        }
      }
      continue;
    }
    if (message.role === "assistant") {
      const { stopReason, errorMessage } = message;
      facts.answer = { text: textOf(message), finished: finishedAnswer(message), ...(stopReason === undefined ? {} : { stopReason }), ...(errorMessage === undefined ? {} : { errorMessage }) };
    }
  }
  return facts;
}

const clip = (text: string, max: number): string => {
  const chars = Array.from(text.trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
};
const failedResult = (text: string): string => (/^failed:/i.test(text) ? text : `Failed: ${text}`);

/**
 * The end of a run, from what one look saw. Frames never decide; a server that did not send the prompt sees the same outbox entry,
 * child and transcript as the one that did.
 *
 * Not begun: a failed entry fails the run, unless omp may have had the message, which only a proven absence fails (not in the
 * transcript, the child settled or gone, for QUIET_MS). Held: still starting, until START_MAX_MS. Begun: the limits and the user's Stop
 * end it, with an abort only while its message is still the session's current turn; once the session is quiet, or gone, the transcript's
 * last word ends it: an error, an abort, a finished answer by its result line, or after QUIET_MS without one.
 */
export function decideRun(facts: RunFacts): RunVerdict {
  const { run, now } = facts;
  const stopped = run.stop_at !== null;
  const cost = typeof facts.cost === "number" ? facts.cost : null;
  // The run's own cost: the session's total minus what it was before; unknown when either is.
  const ownCost = cost !== null && run.cost_before !== null ? Math.max(0, cost - run.cost_before) : null;
  const finish = (state: "worked" | "failed", result: string, abort: boolean, extra: { answer?: string; unchanged?: boolean; silent?: boolean } = {}): Extract<RunVerdict, { kind: "abort" | "end" }> => {
    const unchanged = extra.unchanged === true;
    // A look that saw the run begin marks it so at the end too: the session's own notifications stay mute for a minute after.
    const begunSeenAt = run.begun_at ?? read?.begunAt ?? (handedOff ? now : undefined);
    const end: RunEnd = {
      state, result, cost: ownCost, answer: extra.answer ?? null, unchanged,
      notify: extra.silent === true ? false : notifyFor(run.tells, state, unchanged, stopped),
      ...(begunSeenAt === undefined ? {} : { begunAt: begunSeenAt }),
    };
    return abort ? { kind: "abort", end } : { kind: "end", end };
  };
  const takeBack = (result: string): RunVerdict => { const verdict = finish("failed", result, false); return { kind: "unsend", end: verdict.end }; };
  const transcript = facts.transcript;
  const read = transcript !== null && transcript !== "gone" && transcript !== "noFile" ? transcript : null;
  // A session that has no file yet (omp writes it with the first answer) proves the hand-off by omp's own receipt of the entry: begun all the same.
  const handedOff = transcript === "noFile" && facts.child.kind === "live" && facts.entry?.state === "delivered" && facts.entry.settlement === "native";
  if (!(read?.begun ?? false) && run.begun === 0 && !handedOff) {
    // No entry read (or none yet): the look gets the prompt out; nothing is decided here.
    const entry = facts.entry;
    if (!entry) return { kind: "go", progress: { begun: false, begunAt: null, waiting: run.waiting === 1, waitedMs: 0, quietSince: run.quiet_since } };
    if (entry.state === "failed" && !entry.mayHaveBeenSent) return finish("failed", entry.error ?? "The message was not sent", false);
    if (entry.state === "delivered" && entry.settlement === "none") return finish("failed", "Its prompt was removed", false, { silent: true });
    if (stopped) {
      if (entry.state === "held" || entry.state === "waiting_host") return takeBack("Stopped by you");
      if (entry.state === "delivering") return { kind: "go", progress: { begun: false, begunAt: null, waiting: run.waiting === 1, waitedMs: 0, quietSince: null } };
      return finish("failed", "Stopped by you", false);
    }
    let quietSince: number | null = null;
    if (entry.state === "failed") {
      // No file at all, or a transcript without it, in a session that is not working: the message never reached omp's turn.
      const absent = (read !== null || transcript === "noFile") && (facts.child.kind === "none" || (facts.child.kind === "live" && facts.child.settled));
      if (absent && run.quiet_since !== null && now - run.quiet_since >= QUIET_MS) return finish("failed", entry.error ?? "The message did not reach the session", false);
      quietSince = absent ? run.quiet_since ?? now : null;
    }
    // A prompt still held by the outbox would go out later: it is taken back before the run ends.
    if (now - run.started_at >= START_MAX_MS) {
      const result = run.waiting === 1 ? "Its session was busy" : "It did not start";
      return entry.state === "held" || entry.state === "waiting_host" ? takeBack(result) : finish("failed", result, false);
    }
    return { kind: "go", progress: { begun: false, begunAt: null, waiting: run.waiting === 1, waitedMs: 0, quietSince } };
  }
  const begunAt = run.begun_at ?? read?.begunAt ?? now;
  const waiting = facts.child.kind === "live" && facts.child.awaitingInput;
  // Time nobody looked (this server off, the run taken over after its lease) is no working time: a gap past one lease counts as waited.
  const gap = Math.max(0, now - (run.looked_at ?? begunAt) - LEASE_MS);
  const waitedMs = (waiting ? Math.min(Math.max(0, now - Math.max(run.looked_at ?? begunAt, begunAt)), LEASE_MS) : 0) + gap;
  const laterPrompt = read?.laterPrompt === true;
  const quiet = facts.child.kind === "none" || (facts.child.kind === "live" && facts.child.settled && !facts.child.awaitingInput);
  const unknown = facts.child.kind === "unknown";
  // A live session whose transcript cannot be read proves nothing: no end, and no quiet clock; only the limits and Stop still count.
  const unreadable = transcript === null && facts.child.kind === "live";
  // Once someone else's message follows the run's, the turn is theirs: a limit ends the run, never aborts it.
  const theirs = laterPrompt || read?.foreign === true;
  const answer = read?.answer ?? null;
  // The run's turn is over once the session is quiet, or another prompt ended it; the transcript then has the last word.
  if (!unreadable && (quiet || laterPrompt)) {
    if (answer?.stopReason === "error") return finish("failed", answer.errorMessage?.trim() || "Failed", false);
    if (answer?.stopReason === "aborted") return finish("failed", "Stopped", false);
    if (answer?.finished) {
      const result = parseJobResult(answer.text);
      const answerKept = clip(answer.text, MAX_ANSWER_CHARS);
      if (result.verdict === "failed") return finish("failed", failedResult(result.result ?? "Failed"), false, { answer: answerKept });
      return finish("worked", result.result ?? (result.verdict === "unchanged" ? "No change" : "Done"), false, { answer: answerKept, unchanged: result.verdict === "unchanged" });
    }
  }
  const progress: RunProgress = { begun: true, begunAt, waiting, waitedMs, quietSince: null };
  const overMinutes = run.max_minutes !== null && now - begunAt - run.waited_ms - waitedMs > run.max_minutes * 60_000;
  const overCost = run.max_cost !== null && cost !== null && run.cost_before !== null && cost - run.cost_before > run.max_cost;
  // A computer that cannot be reached proves nothing is over: the limits wait for it.
  if ((overMinutes || overCost) && !unknown) {
    return finish("failed", overMinutes ? `Stopped after ${run.max_minutes} min` : `Stopped at $${run.max_cost?.toFixed(2)}`, !theirs && !quiet);
  }
  if (stopped) {
    if (unknown) return finish("failed", "Stopped by you; its computer could not be reached", false);
    // The user's Stop aborts the turn even when a steer went into it: they asked for the run to stop.
    return finish("failed", "Stopped by you", !laterPrompt && !quiet);
  }
  if (quiet && !unreadable) {
    if (run.quiet_since !== null && now - run.quiet_since >= QUIET_MS) return finish("failed", facts.child.kind === "none" ? "The session stopped before it finished" : "No answer", false);
    progress.quietSince = run.quiet_since ?? now;
  }
  return { kind: "go", progress };
}

const defaultSchedule: Required<JobDeps>["schedule"] = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

function notifyChanged(): void {
  // In-process only: the other server's pages hear of its own changes.
  void import("../rpc-manager")
    .then(({ notifyRunningChange }) => notifyRunningChange({ refreshSessionList: true }))
    .catch((error) => warn("the session list was not refreshed", error));
}

/** The error text of a failed agent command's answer. */
async function commandError(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => null);
  return isRecord(body) && typeof body.error === "string" ? body.error : `HTTP ${response.status}`;
}

const settlement = (live: AgentSessionWrapper): Promise<Settlement> => live.readSettlement();

/** omp's own account of the session being quiet (lib/rpc-manager.ts `editMessage`'s rule), as the wrapper reports it. */
function isQuiet(live: AgentSessionWrapper, state: Settlement): boolean {
  return state.isSettled !== false && state.hasPendingAsyncWork !== true && !state.isStreaming && !state.isCompacting
    && state.queuedMessageCount === 0 && !live.isRunning();
}

/** Whether a subagent still works. After an abort omp calls the session settled although its background subagents go on. */
async function subagentsAtWork(live: AgentSessionWrapper): Promise<boolean> {
  const roster: unknown = await live.send({ type: "get_subagents" });
  return isRecord(roster) && Array.isArray(roster.subagents)
    && roster.subagents.some((agent) => isRecord(agent) && (agent.status === "pending" || agent.status === "started" || agent.status === "running"));
}

/** The session's transcript from its host, earlier history included; null when unreadable. "gone": the host has no file for a session
 * without a child; "noFile": a live one has none yet (omp writes it with the first answer). */
async function readTranscript(host: Host, sessionId: string, runId: string, absentIsGone: boolean): Promise<TranscriptFacts | "gone" | "noFile" | null> {
  const read = await host.sessionOps.readContext(sessionId, undefined, { boundary: false, deferThinking: true, deferMedia: true, deferBodies: true, includePreCompaction: true, sync: null });
  if (!read.ok || !isRecord(read.value)) return read.ok ? null : read.status === 404 ? (absentIsGone ? "gone" : "noFile") : null;
  const context: unknown = read.value.context;
  if (!isRecord(context) || !Array.isArray(context.messages)) return null;
  // The host builds a context's rows as AgentMessages (lib/types.ts `SessionContext`); omp-web's resume prompt is told apart by its text.
  const messages = context.messages as SessionContext["messages"];
  const { RESUME_PROMPT } = await import("../hosts/host-resume");
  return transcriptFacts(messages, runId, RESUME_PROMPT);
}

/** The session's own advisor setting: a child started with the advisor keeps it, a different flag would replace the child (lib/agent-command.ts). */
const advisorOf = async (sessionId: string): Promise<boolean> => (await import("../rpc-manager")).getRpcSession(sessionId)?.advisorSpawned ?? false;

const defaultSessions: JobSessions = {
  async hostState(hostId) {
    const host = getHost(hostId);
    return host ? (isLinkUp(host.status()) ? "online" : "offline") : "gone";
  },

  async sessionState(sessionId) {
    // Lazy: api-utils and outbox-handoff pull in rpc-manager, which loads the agent tools.
    const [{ resolveSessionHostOr404, hostOfflineResponse }, { liveChild }] = await Promise.all([import("../api-utils"), import("../outbox-handoff")]);
    const resolved = await resolveSessionHostOr404(sessionId);
    if ("response" in resolved) return resolved.response.status === 404 ? "gone" : "offline";
    if (hostOfflineResponse(resolved.host)) return "offline";
    try {
      const live = await liveChild(sessionId);
      return isQuiet(live, await settlement(live)) && !live.isAwaitingInput() ? "ready" : "busy";
    } catch (error) {
      // No child anywhere is a stopped session, ready for the outbox to start; a child not attached here yet proves nothing.
      return error instanceof HostOpError && error.status === 409 ? "ready" : "unknown";
    }
  },

  async startSession(job, name) {
    const { startNewRpcSession } = await import("../rpc-manager");
    const host = getHost(job.hostId);
    if (!host) return { ok: false, error: "Its computer is no longer linked" };
    const started = await startNewRpcSession(host, job.cwd, undefined, false, true);
    if (!started.ok) return { ok: false, error: started.error };
    const { session, realSessionId } = started.value;
    try {
      await session.withPendingCommand(() => session.send({ type: "set_session_name", name }, { preserveUnknownDelivery: true }), true);
    } catch (error) {
      await session.destroyAndWait().catch(() => undefined);
      return { ok: false, error: errorText(error) };
    }
    return { ok: true, sessionId: realSessionId };
  },

  async endSession(sessionId) {
    const { getRpcSession } = await import("../rpc-manager");
    await getRpcSession(sessionId)?.destroyAndWait().catch(() => undefined);
  },

  async configure(sessionId, job) {
    const { runAgentCommand } = await import("../agent-command");
    const { JOB_OUTBOX_OWNER } = await import("../message-outbox");
    const commands: Record<string, unknown>[] = [
      ...(job.model ? [{ type: "set_model", provider: job.model.provider, modelId: job.model.modelId }] : []),
      ...(job.thinkingLevel ? [{ type: "set_thinking_level", level: job.thinkingLevel }] : []),
    ];
    // The session's own advisor setting, so a child started with it is not replaced for a setting.
    const advisor = await advisorOf(sessionId);
    for (const command of commands) {
      const response = await runAgentCommand(sessionId, command, advisor, JOB_OUTBOX_OWNER);
      if (!response.ok) throw new Error(await commandError(response));
    }
  },

  async readCost(sessionId) {
    const { resolveSessionHostOr404 } = await import("../api-utils");
    const resolved = await resolveSessionHostOr404(sessionId);
    if ("response" in resolved) return resolved.response.status === 404 ? 0 : "unknown";
    for (let read = 0; read < MAX_USAGE_READS; read++) {
      const usage = await resolved.host.sessionOps.readSessionUsage(sessionId);
      if (!usage.ok) return usage.status === 404 ? 0 : "unknown";
      if (usage.value.complete) return usage.value.total.cost;
    }
    return "unknown";
  },

  async send(runId, sessionId, message, origin) {
    const { runOutboxCommand, outboxScope, JOB_OUTBOX_OWNER } = await import("../message-outbox");
    // A throw is left to the look: the outbox may hold the entry although it did not answer.
    return deliveryOf(await runOutboxCommand(sessionId, { type: "outbox_add", id: entryIdOf(runId), scope: outboxScope(), mode: "prompt", message }, false, JOB_OUTBOX_OWNER, origin));
  },

  async entryState(entryId) {
    const { outboxEntryState } = await import("../message-outbox");
    return outboxEntryState(entryId);
  },

  async look(sessionId, runId, needTranscript) {
    // Lazy: outbox-handoff and api-utils pull in rpc-manager, which loads the agent tools.
    const [{ liveChild }, { resolveSessionHostOr404 }] = await Promise.all([import("../outbox-handoff"), import("../api-utils")]);
    let live: AgentSessionWrapper | undefined;
    try {
      live = await liveChild(sessionId);
    } catch (error) {
      // Only a 409 is a child proven absent on every host; a computer that cannot be reached (offline, a failed read) decides nothing.
      if (!(error instanceof HostOpError && error.status === 409)) return { child: { kind: "unknown" }, transcript: null };
    }
    if (!live) {
      const resolved = await resolveSessionHostOr404(sessionId);
      return { child: { kind: "none" }, transcript: "host" in resolved ? await readTranscript(resolved.host, sessionId, runId, true) : null };
    }
    const state = await settlement(live);
    const child: ChildState = { kind: "live", settled: isQuiet(live, state), awaitingInput: live.isAwaitingInput() };
    // A begun run in a session that simply works: the whole transcript would say nothing new.
    if (!needTranscript && child.kind === "live" && !child.settled && !child.awaitingInput) return { child, transcript: null };
    return { child, transcript: await readTranscript(live.host, live.sessionId, runId, false) };
  },

  async abort(sessionId) {
    const { runAgentCommand } = await import("../agent-command");
    const { JOB_OUTBOX_OWNER } = await import("../message-outbox");
    const response = await runAgentCommand(sessionId, { type: "abort" }, await advisorOf(sessionId), JOB_OUTBOX_OWNER);
    if (!response.ok) throw new Error(await commandError(response));
  },

  async quietAfterAbort(sessionId, waitMs) {
    const { liveChild } = await import("../outbox-handoff");
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        const live = await liveChild(sessionId);
        if (isQuiet(live, await settlement(live)) && !(await subagentsAtWork(live))) return true;
      } catch (error) {
        if (error instanceof HostOpError && error.status === 409) return true;
      }
      if (Date.now() >= deadline) return false;
      await Bun.sleep(250);
    }
  },

  async kill(sessionId) {
    const { liveChild } = await import("../outbox-handoff");
    let live: AgentSessionWrapper | undefined;
    try {
      live = await liveChild(sessionId);
    } catch (error) {
      // No child anywhere is a session already stopped; anything else is tried again on the next look.
      if (!(error instanceof HostOpError && error.status === 409)) throw error;
    }
    // What the unresponsive-session path does: the shared child really ends, on its own computer.
    await live?.destroyAndWait("job-stopped", true);
  },

  async outboxRemove(sessionId, entryId) {
    const { runOutboxCommand, JOB_OUTBOX_OWNER } = await import("../message-outbox");
    const response = await runOutboxCommand(sessionId, { type: "outbox_remove", id: entryId }, false, JOB_OUTBOX_OWNER);
    if (response.status === 409) return "dispatched";
    const body: unknown = await response.json().catch(() => null);
    return isRecord(body) && isRecord(body.data) && body.data.removed === true ? "removed" : "gone";
  },

  markWorker(sessionId) {
    setSessionWorkerMarked(sessionId, "worker");
  },

  publish(event) {
    publishNotification(event);
  },

  isNotifier(hostId) {
    return isNotifier(hostId);
  },
};

function release(state: RunnerState, id: string, sessionId: string | null): void {
  state.held.delete(id);
  if (sessionId !== null) state.sessions.delete(sessionId);
}

/** Ends a held run and lets go of it. */
function endHeld(state: RunnerState, row: JobRunRow, lease: Lease, end: RunEnd, now: number): void {
  endRun(row.id, lease, end, now);
  release(state, row.id, row.session_id);
}

const failedStart = (job: Job, result: string): RunEnd => ({ state: "failed", result, notify: notifyFor(job.tells, "failed", false, false) });

/**
 * The session the run prompts: the one on the row or the job's own when it can take the prompt (busy: the run waits), else a new
 * one, its id written to the row before anything is sent. Its id, or null when the run waits, ended or lost its lease meanwhile.
 */
async function startSessionFor(state: RunnerState, row: JobRunRow, lease: Lease, job: Job): Promise<string | null> {
  const d = state.deps;
  // Nothing reached the session, so nothing is left to take back or abort: the start limit ends the run here, where decideRun never sees it.
  const gaveUp = (waiting: boolean): void => {
    if (d.now() - row.started_at >= START_MAX_MS) endHeld(state, row, lease, failedStart(job, waiting ? "Its session was busy" : "It did not start"), d.now());
  };
  const host = await d.sessions.hostState(row.host_id);
  if (host === "offline") {
    gaveUp(row.waiting === 1);
    return null;
  }
  if (host === "gone") {
    endHeld(state, row, lease, failedStart(job, "Its computer is no longer linked"), d.now());
    return null;
  }
  let sessionId = row.session_id ?? (job.where === "same" ? job.sameSessionId : null);
  if (sessionId !== null) {
    const ready = await d.sessions.sessionState(sessionId);
    if (ready === "offline" || ready === "unknown") {
      gaveUp(row.waiting === 1);
      return null;
    }
    if (ready === "busy") {
      if (recordRunWaiting(row.id, lease, d.now())) gaveUp(true);
      else release(state, row.id, row.session_id);
      return null;
    }
    if (ready === "gone") {
      setJobSession(job.id, null, job);
      sessionId = null;
    }
  }
  let startedNew = false;
  if (sessionId === null) {
    const started = await d.sessions.startSession(job, sessionNameFor(job, d.now()));
    if (!started.ok) {
      endHeld(state, row, lease, failedStart(job, started.error), d.now());
      return null;
    }
    sessionId = started.sessionId;
    startedNew = true;
  }
  // A server that lost the lease meanwhile ends its empty session and stops; the daemon ends one a crash left behind.
  if (!recordRunSession(row.id, lease, sessionId, job.where === "same" && !startedNew ? null : 0, d.now())) {
    if (startedNew) await d.sessions.endSession(sessionId);
    release(state, row.id, row.session_id);
    return null;
  }
  // Only while the job still names that folder and computer: edited meanwhile, its own session stays the new folder's.
  if (job.where === "same" && job.sameSessionId !== sessionId) setJobSession(job.id, sessionId, job);
  if (startedNew) d.sessions.markWorker(sessionId);
  release(state, row.id, row.session_id);
  state.held.set(row.id, lease);
  state.sessions.add(sessionId);
  return sessionId;
}

/** Sets model and thinking level, reads the session's cost and adds the prompt to the outbox: "sent", "again" (the outbox asks to
 * retry: nothing was stored) or "ended". A throw is left to the look: the outbox may hold the entry although it did not answer. */
async function sendPrompt(state: RunnerState, row: JobRunRow, sessionId: string, lease: Lease, job: Job): Promise<"sent" | "again" | "ended"> {
  const d = state.deps;
  try {
    await d.sessions.configure(sessionId, job);
  } catch (error) {
    endHeld(state, row, lease, failedStart(job, errorText(error)), d.now());
    return "ended";
  }
  let cost: number | "unknown" = "unknown";
  if (job.where === "same") {
    try {
      cost = await d.sessions.readCost(sessionId);
    } catch (error) {
      warn(`the cost of ${sessionId} could not be read`, error);
    }
  } else cost = 0;
  // A cost limit with no starting cost would never hold: the prompt waits for a readable one.
  if (job.maxCost !== null && cost === "unknown") return "again";
  if (!recordRunSession(row.id, lease, sessionId, typeof cost === "number" ? cost : null, d.now())) {
    release(state, row.id, sessionId);
    return "ended";
  }
  const last = job.tells === "changed" ? lastWorkedAnswer(job.id) : undefined;
  const delivery = await d.sessions.send(row.id, sessionId, jobMessage(job, row, last), jobOrigin(job, row, d.now()));
  if (delivery === "ok") return "sent";
  if (delivery === "retry") return "again";
  if (delivery === "gone") setJobSession(job.id, null);
  endHeld(state, row, lease, failedStart(job, delivery === "gone" ? "Its session is gone" : `The prompt was refused (${delivery.rejected})`), d.now());
  return "ended";
}

/** One look at a run this server holds: renews the lease, gets its prompt out when it has none, and decides its end. */
async function look(state: RunnerState, row: JobRunRow, lease: Lease): Promise<void> {
  const d = state.deps;
  if (!renewLease(row.id, lease, d.now())) {
    release(state, row.id, row.session_id);
    return;
  }
  const job = getJob(row.job_id);
  if (!job) {
    release(state, row.id, row.session_id);
    return;
  }
  const readEntry = async (): Promise<EntryState | null | undefined> => {
    try {
      return await d.sessions.entryState(entryIdOf(row.id));
    } catch (error) {
      warn(`the outbox entry of run ${row.id} could not be read`, error);
      return undefined;
    }
  };
  let sessionId = row.session_id;
  let entry: EntryState | null | undefined;
  if (row.begun === 0) {
    entry = await readEntry();
    // Stopped before anything was sent: nothing to take back, nothing to abort.
    if (entry === null && row.stop_at !== null) {
      endHeld(state, row, lease, { state: "failed", result: "Stopped by you", notify: false }, d.now());
      return;
    }
    if (entry === null) {
      // An hour without an entry (the outbox full or failing, the cost unreadable): as a run that never started.
      if (d.now() - row.started_at >= START_MAX_MS) {
        endHeld(state, row, lease, failedStart(job, row.waiting === 1 ? "Its session was busy" : "It did not start"), d.now());
        return;
      }
      // Whichever session the row names is checked first, so a take-over whose empty session was ended meanwhile starts another.
      sessionId = await startSessionFor(state, row, lease, job);
      if (sessionId === null) return;
      const fresh = getRun(row.id);
      if (!fresh || fresh.lease_id !== lease.id) {
        release(state, row.id, sessionId);
        return;
      }
      row = fresh;
      // A session is on the row before any entry can be, so here there is one.
      const outcome = await sendPrompt(state, row, sessionId!, lease, job);
      if (outcome !== "sent") return;
      row = getRun(row.id) ?? row;
      entry = await readEntry();
    }
  }
  const readCost = async (): Promise<number | "unknown"> => {
    try {
      return await d.sessions.readCost(sessionId!);
    } catch (error) {
      warn(`the cost of ${sessionId} could not be read`, error);
      return "unknown";
    }
  };
  // The transcript is read only where it can decide something: before the beginning, on Stop, or once a limit may be over (it says
  // whose turn a limit would abort, so the cost comes first).
  let cost: number | "unknown" | null = row.begun === 1 ? await readCost() : null;
  const overCost = row.max_cost !== null && typeof cost === "number" && row.cost_before !== null && cost - row.cost_before > row.max_cost;
  const overMinutes = row.max_minutes !== null && row.begun_at !== null && d.now() - row.begun_at - row.waited_ms > row.max_minutes * 60_000;
  const seen = await d.sessions.look(sessionId!, row.id, row.begun === 0 || row.stop_at !== null || overCost || overMinutes);
  const { transcript } = seen;
  if (row.begun === 0 && (transcript === "noFile" ? seen.child.kind === "live" : transcript !== null && transcript !== "gone" && transcript.begun)) cost = await readCost();
  const verdict = decideRun({ run: row, entry, child: seen.child, transcript: seen.transcript, cost, now: d.now() });
  switch (verdict.kind) {
    case "go":
      if (!recordRunProgress(row.id, lease, verdict.progress, d.now())) release(state, row.id, sessionId);
      return;
    case "unsend": {
      const removed = await d.sessions.outboxRemove(sessionId!, entryIdOf(row.id));
      // Dispatched meanwhile, or nothing left to take: the next look sees what omp did with the prompt.
      if (removed === "dispatched" || (removed === "gone" && (await readEntry()) !== null)) return;
      endHeld(state, row, lease, verdict.end, d.now());
      return;
    }
    case "abort":
      // Stopped only once the session really is: the abort accepted, then quiet within ABORT_QUIET_MS, else its omp killed for good. A
      // refusal leaves the run active, to be tried again on the next look.
      try {
        await d.sessions.abort(sessionId!);
        if (!(await d.sessions.quietAfterAbort(sessionId!, ABORT_QUIET_MS))) await d.sessions.kill(sessionId!);
      } catch (error) {
        warn(`the session of run ${row.id} could not be stopped`, error);
        return;
      }
      endHeld(state, row, lease, verdict.end, d.now());
      return;
    case "end":
      endHeld(state, row, lease, verdict.end, d.now());
  }
}

/** A due slot: skipped at once when its computer is gone or it is late without catch-up; otherwise admitted once its computer is online,
 * to be looked at with the other held runs. */
async function admitDue(state: RunnerState, job: Job, slot: number): Promise<void> {
  const now = state.deps.now();
  const late = now - slot > LATE_MS;
  const host = await state.deps.sessions.hostState(job.hostId);
  if (host === "gone") {
    skipMissed(job.id, slot, now, { late, result: "Its computer is no longer linked" });
    return;
  }
  if (late && !job.catchUp) {
    skipMissed(job.id, slot, now);
    return;
  }
  if (host !== "online") {
    state.retryDue = true;
    return;
  }
  const result = admitRun(job.id, slot, late, now);
  if (result.kind === "admitted") state.held.set(result.run.id, result.lease);
}

/** The ends not told yet: the host's notifier claims each with one conditional write and publishes; any server may 60 s after the end. */
async function notifyEnds(state: RunnerState): Promise<void> {
  for (const row of pendingNotifications()) {
    const now = state.deps.now();
    if (now - (row.ended_at ?? now) < NOTIFY_ANY_MS && !state.deps.sessions.isNotifier(row.host_id)) continue;
    if (!claimNotification(row.id, now)) continue;
    state.deps.sessions.publish({
      type: "job",
      // A run that failed before it had a session belongs to the job's own session, which the lock may hide.
      sessionId: row.session_id ?? getJob(row.job_id)?.sameSessionId ?? "",
      sessionName: null,
      detail: row.result ?? "",
      job: { id: row.job_id, name: row.job_name, failed: row.state === "failed", hostId: row.host_id, cwd: row.job_cwd },
    });
  }
}

/** One look at the store: takes over free runs, admits due slots, looks at every held run at once and tells the ends. */
async function pass(state: RunnerState): Promise<void> {
  // Another server's writes, or a store it created: this server's pages learn of them here.
  const seen = storeVersion();
  const before = state.observed;
  if (before !== undefined && (before === null || seen === undefined || before.db !== seen.db || before.version !== seen.version)) notifyChanged();
  state.observed = seen ?? null;
  for (const row of claimableRuns(state.deps.now())) {
    if (state.held.has(row.id)) continue;
    const lease = claimRun(row.id, state.deps.now());
    if (lease) state.held.set(row.id, lease);
  }
  // The sessions of the held runs as they are now: a run taken over is watched from here, a moved session by its new id.
  state.sessions.clear();
  for (const id of state.held.keys()) {
    const sessionId = getRun(id)?.session_id;
    if (sessionId) state.sessions.add(sessionId);
  }
  state.retryDue = false;
  for (const job of dueJobs(state.deps.now())) {
    if (state.stopped) return;
    try {
      await admitDue(state, job, job.nextAt ?? state.deps.now());
    } catch (error) {
      warn(`job ${job.name} could not be admitted`, error);
    }
  }
  // Admitted first, then every held run looked at at once: one slow start, or a computer's timeout, delays no other run past its lease.
  const looks: Promise<void>[] = [];
  for (const [id, lease] of [...state.held]) {
    const row = getRun(id);
    if (!row || row.lease_id !== lease.id) {
      release(state, id, row?.session_id ?? null);
      continue;
    }
    looks.push(look(state, row, lease).catch((error) => warn(`run ${id} could not be looked at`, error)));
  }
  await Promise.all(looks);
  armLease(state);
  if (state.stopped) return;
  try {
    await notifyEnds(state);
  } catch (error) {
    warn("the ends of the runs could not be told", error);
  }
}

/** Arms the timer from the same clock read the due list was read with: a slot that becomes due in between is neither due nor future. */
function arm(state: RunnerState, now: number): void {
  state.cancel?.();
  state.cancel = undefined;
  if (state.stopped) return;
  let delay = CEILING_MS;
  try {
    const due = nextDueAt(now);
    if (due !== null) delay = Math.min(delay, Math.max(0, due - now));
  } catch (error) {
    warn("the next job could not be read", error);
  }
  if (state.retryDue) delay = Math.min(delay, RETRY_MS);
  if (state.held.size > 0) delay = Math.min(delay, ACTIVE_MS);
  try {
    state.cancel = state.deps.schedule(() => {
      state.cancel = undefined;
      fire(state);
    }, delay);
  } catch (error) {
    warn("the next tick could not be scheduled", error);
  }
}

/** Renews every held lease every LEASE_TICK_MS while runs are held, apart from the passes: a slow look costs no run its lease. */
function armLease(state: RunnerState): void {
  state.leaseCancel?.();
  state.leaseCancel = undefined;
  if (state.stopped || state.held.size === 0) return;
  try {
    state.leaseCancel = state.deps.schedule(() => {
      state.leaseCancel = undefined;
      const now = state.deps.now();
      for (const [id, lease] of [...state.held]) {
        let held = false;
        try {
          held = renewLease(id, lease, now);
        } catch (error) {
          warn(`the lease of run ${id} could not be renewed`, error);
        }
        if (!held) release(state, id, getRun(id)?.session_id ?? null);
      }
      armLease(state);
    }, LEASE_TICK_MS);
  } catch (error) {
    warn("the lease timer could not be scheduled", error);
  }
}

/** One pass at a time, joined by whatever asks meanwhile (which asks for one more); nothing it starts escapes as a rejection. */
function runPass(state: RunnerState): Promise<void> {
  if (state.stopped) return Promise.resolve();
  if (state.inflight) {
    state.wake = true;
    return state.inflight;
  }
  const done = (async () => {
    try {
      await pass(state);
    } catch (error) {
      warn("tick failed", error);
    } finally {
      state.inflight = undefined;
      if (state.wake && !state.stopped) {
        state.wake = false;
        fire(state);
        return;
      }
      arm(state, state.deps.now());
    }
  })();
  state.inflight = done;
  return done;
}

const fire = (state: RunnerState): void => {
  void runPass(state);
};

/** After a change in this process (a job saved, paused, stopped, run now): this server's pages refresh, and a pass runs at once. */
export function pokeJobs(): void {
  const state = globalThis.__ompJobs;
  if (!state || state.stopped) return;
  notifyChanged();
  fire(state);
}

/** One pass now, to its end, with the passes it asks for; the timer goes on from there. */
export async function tickJobs(): Promise<void> {
  const state = globalThis.__ompJobs;
  if (!state) return;
  await runPass(state);
  while (state.inflight) await state.inflight;
}

export function startJobs(deps: JobDeps = {}): void {
  if (globalThis.__ompJobs) return;
  const state: RunnerState = {
    deps: { now: deps.now ?? Date.now, schedule: deps.schedule ?? defaultSchedule, sessions: deps.sessions ?? defaultSessions },
    stopped: false,
    wake: false,
    held: new Map(),
    sessions: new Set(),
    retryDue: false,
    detach: [],
  };
  globalThis.__ompJobs = state;
  state.detach.push(onJobStoreChange(pokeJobs));
  process.once("exit", stopJobs);
  // Lazy for the same reason as the defaults: rpc-manager loads the agent tools that load this module's sibling.
  void import("../rpc-manager")
    .then(({ onSessionMove, tapSessionFrames }) => {
      if (state.stopped) return;
      state.detach.push(tapSessionFrames((wrapper, event) => {
        if (globalThis.__ompJobs === state && !state.stopped && state.sessions.has(wrapper.sessionId) && LOOK_FRAMES.has(event.type)) fire(state);
      }));
      state.detach.push(onSessionMove((from, to) => {
        try {
          renameSessionJobs(from, to);
        } catch (error) {
          warn(`the jobs of ${from} did not follow the move`, error); // rpc-manager calls listeners unguarded
        }
      }));
    })
    .catch((error) => warn("session frames and moves are not followed", error));
  // A computer back online takes the runs and slots that waited for it.
  state.detach.push(onHostHello(() => {
    if (globalThis.__ompJobs === state) fire(state);
  }));
  // Armed from now, and a slot that came due while this server was off goes out at once.
  arm(state, state.deps.now());
  fire(state);
}

export function stopJobs(): void {
  const state = globalThis.__ompJobs;
  if (!state) return;
  state.stopped = true;
  state.cancel?.();
  state.leaseCancel?.();
  state.leaseCancel = undefined;
  for (const detach of state.detach) detach();
  process.off("exit", stopJobs);
  globalThis.__ompJobs = undefined;
  closeJobStore();
}
