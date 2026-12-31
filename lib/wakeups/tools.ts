import type { HostToolDefinition } from "../pi-types";
// Types only: agent-tools.ts imports this module for its tool names, so a runtime import back would be a cycle.
import type { AgentToolContext } from "../agent-tools";
import { readAgentToolsEnabledFromDisk } from "../web-settings";
import { MAX_PENDING_PER_SESSION, MAX_SENT_PER_DAY, addWakeup, cancelWakeup, findWakeupByRequest, listPendingWakeups, type Wakeup } from "./store";

/**
 * The two wake-up agent tools (AGENTS.md "Wake-ups"), run on the web server for the calling session only.
 * agent-tools.ts delegates here after its enabled and rate checks. A wake-up is kept by lib/wakeups/store.ts and
 * sent by lib/wakeups/runner.ts as a new turn of the same session, also while its omp is stopped.
 */

export const WAKEUP_TOOL_NAMES = new Set(["wake_me", "cancel_wakeup"]);
/** Both are safe to run again after a server restart: `wake_me` answers the wake-up the same call already made, and `cancel_wakeup` cancels or lists. */
export const WAKEUP_REPLAY_SAFE_TOOLS = WAKEUP_TOOL_NAMES;

export const MAX_NOTE_CHARS = 4000;
export const MIN_AHEAD_MS = 60_000;
export const MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;

const OTHER_HOST_ZONE = 'This session runs on another host, so omp-web does not know its time zone: use "in" (for example "2h"), or give "at" with its offset (2027-01-02T09:00+02:00 or 2027-01-02T07:00Z).';

export const WAKEUP_TOOL_DEFINITIONS: HostToolDefinition[] = [
  {
    name: "wake_me",
    description:
      "Wake this session later with a note to yourself: the only timer that outlives your turn (a background `sleep` dies when omp-web stops the idle session). "
      + "At that time omp-web sends the note as a new turn, starting the session again if it was stopped. Use it whenever you tell the user you will check, retry or "
      + "continue something later, such as after a quota reset; never promise a later check without it. The user sees it in the chat and can cancel it or trigger it now. "
      + "Their messages before then do not cancel it: cancel it with cancel_wakeup when it is no longer needed. "
      + "Give exactly one of in (45m, 2h30m, 1d) or at (23:50 is the next occurrence in the server's time zone; 2027-01-02T09:00 is a local date and time; an offset or Z "
      + `makes it exact). Anything 1 minute to 366 days ahead; a session on another host needs in, or at with an offset. At most ${MAX_PENDING_PER_SESSION} pending `
      + `wake-ups per session and ${MAX_SENT_PER_DAY} wake-ups in 24 hours.`,
    parameters: {
      type: "object",
      properties: {
        in: { type: "string", description: "How far ahead: 45m, 2h30m or 1d.", example: "2h30m" },
        at: { type: "string", description: "When: 23:50, 2027-01-02T09:00, 2027-01-02T09:00+02:00 or 2027-01-02T07:00Z.", example: "23:50" },
        note: { type: "string", description: `What to do or continue then, 1 to ${MAX_NOTE_CHARS} characters.`, example: "Check whether the quota reset, then continue the release notes." },
      },
      required: ["note"],
    },
  },
  {
    name: "cancel_wakeup",
    description: "Cancel one of this session's pending wake-ups by its id, or list them when id is left out.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "The wake-up's id, as wake_me and cancel_wakeup return it." } },
    },
  },
];

const pad = (n: number) => String(n).padStart(2, "0");

/** `2026-12-30T23:50:00+01:00`: the server's local time with its offset, so a reader in another zone still knows the instant. */
export function formatLocalIso(at: number): string {
  const d = new Date(at);
  const offset = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    + `${offset < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

/** `4h 19m`, `1d 2h`, `45m`: the two most significant units of a duration; a time already past reads as `0m`. */
export function formatIn(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days) return `${days}d${hours ? ` ${hours}h` : ""}`;
  if (hours) return `${hours}h${mins ? ` ${mins}m` : ""}`;
  return `${mins}m`;
}

function stringArg(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (typeof value !== "string" || !value.trim()) throw new Error(`Agent tool argument "${field}" is required and must be a non-empty string.`);
  return value.trim();
}

const IN_RE = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?$/;

/** `45m`, `2h30m`, `1d 2h` (spaces around a unit allowed, never inside a number) as epoch ms; zero for anything else. */
export function parseIn(raw: string): number {
  const match = IN_RE.exec(raw.trim().replace(/\s+(?=[dhm])/g, "").replace(/([dhm])\s+(?=\d)/g, "$1"));
  if (!match || match[0] === "") throw new Error('Agent tool argument "in" must be a duration like 45m, 2h30m or 1d.');
  return Number(match[1] ?? 0) * 1440 * 60_000 + Number(match[2] ?? 0) * 3_600_000 + Number(match[3] ?? 0) * 60_000;
}

const CLOCK_RE = /^(\d{1,2}):(\d{2})$/;
const LOCAL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}(?:\.\d{1,9})?))?$/;
const ZONED_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}(?:\.\d{1,9})?))?(Z|[+-]\d{2}:\d{2})$/;

/** Whether the calendar date exists: `Date.parse` and `new Date` quietly turn 2027-02-30 into March. */
function validDate(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function validClock(hour: number, minute: number, second: number | undefined): boolean {
  return hour <= 23 && minute <= 59 && (second === undefined || second <= 59);
}

const secondsMs = (second: string | undefined): number => second === undefined ? 0 : Math.round(Number(second) * 1000);

/**
 * Every instant at which this zone's clock reads that wall time on that calendar day: two when a DST change doubles
 * the hour, one normally, and none when the change skips it (the local constructor's pick stands in for the skipped time).
 */
function localInstants(year: number, month: number, day: number, hour: number, minute: number, ms: number): number[] {
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0, ms);
  const probe = new Date(year, month - 1, day, hour, minute).getTime();
  const offsets = new Set([probe - 86_400_000, probe, probe + 86_400_000].map((at) => new Date(at).getTimezoneOffset()));
  const instants = [...offsets].map((offset) => wall + offset * 60_000)
    .filter((at) => { const d = new Date(at); return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day && d.getHours() === hour && d.getMinutes() === minute; });
  return instants.length ? instants.sort((a, b) => a - b) : [new Date(year, month - 1, day, hour, minute, 0, ms).getTime()];
}

/** The next of that day's occurrences strictly after `now`, or null when they are all past. */
function wallTimeAfter(year: number, month: number, day: number, hour: number, minute: number, ms: number, now: number): number | null {
  return localInstants(year, month, day, hour, minute, ms).find((at) => at > now) ?? null;
}

function checkAhead(field: string, dueAt: number, now: number): void {
  if (dueAt < now + MIN_AHEAD_MS) throw new Error(`Agent tool argument "${field}" is less than a minute ahead or in the past. The server's time is now ${formatLocalIso(now)}.`);
  if (dueAt > now + MAX_AHEAD_MS) throw new Error(`Agent tool argument "${field}" is more than 366 days ahead. The server's time is now ${formatLocalIso(now)}.`);
}

/**
 * The instant `at` names, in one of its three forms. `local` false (a session on another host) refuses the two
 * forms read in the server's zone, which is not that host's. Throws on a time that does not exist, is not at
 * least a minute ahead, or is a clock time asked during its own minute (it would have to roll to tomorrow).
 */
export function parseAt(raw: string, now: number, { local }: { local: boolean }): number {
  const clock = CLOCK_RE.exec(raw);
  if (clock) {
    if (!local) throw new Error(OTHER_HOST_ZONE);
    const hour = Number(clock[1]);
    const minute = Number(clock[2]);
    if (!validClock(hour, minute, undefined)) throw new Error(`Agent tool argument "at" is not a clock time: ${raw}.`);
    const current = new Date(now);
    if (current.getHours() === hour && current.getMinutes() === minute) {
      throw new Error(`Agent tool argument "at" (${raw}) is the server's current minute, so the next one would be tomorrow. The server's time is now ${formatLocalIso(now)}; give a later time, a date, or use "in".`);
    }
    // Today's occurrence (the second one when a DST change doubled the hour and the first is past), else tomorrow's by the calendar.
    const today = new Date(now);
    const dueAt = wallTimeAfter(today.getFullYear(), today.getMonth() + 1, today.getDate(), hour, minute, 0, now)
      ?? (() => { const tomorrow = new Date(now); tomorrow.setDate(tomorrow.getDate() + 1); return wallTimeAfter(tomorrow.getFullYear(), tomorrow.getMonth() + 1, tomorrow.getDate(), hour, minute, 0, now); })();
    if (dueAt === null) throw new Error(`Agent tool argument "at" is less than a minute ahead or in the past. The server's time is now ${formatLocalIso(now)}.`);
    checkAhead("at", dueAt, now);
    return dueAt;
  }
  const zoned = ZONED_DATE_RE.exec(raw);
  if (zoned) {
    const [, year, month, day, hour, minute, second, offset] = zoned;
    if (!validDate(Number(year), Number(month), Number(day)) || !validClock(Number(hour), Number(minute), second === undefined ? undefined : Number(second))
      || (offset !== "Z" && (Number(offset.slice(1, 3)) > 14 || Number(offset.slice(4)) > 59))) {
      throw new Error(`Agent tool argument "at" is not a valid date and time: ${raw}.`);
    }
    const offsetMs = offset === "Z" ? 0 : (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4))) * 60_000 * (offset.startsWith("-") ? -1 : 1);
    const dueAt = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), 0, secondsMs(second)) - offsetMs;
    checkAhead("at", dueAt, now);
    return dueAt;
  }
  const plain = LOCAL_DATE_RE.exec(raw);
  if (plain) {
    if (!local) throw new Error(OTHER_HOST_ZONE);
    const [, year, month, day, hour, minute, second] = plain;
    if (!validDate(Number(year), Number(month), Number(day)) || !validClock(Number(hour), Number(minute), second === undefined ? undefined : Number(second))) {
      throw new Error(`Agent tool argument "at" is not a valid date and time: ${raw}.`);
    }
    // A time a DST change doubled has two instants: the first still ahead, else the second; a skipped one takes the local constructor's pick.
    const ms = secondsMs(second);
    const dueAt = wallTimeAfter(Number(year), Number(month), Number(day), Number(hour), Number(minute), ms, now);
    if (dueAt === null) throw new Error(`Agent tool argument "at" is less than a minute ahead or in the past. The server's time is now ${formatLocalIso(now)}.`);
    checkAhead("at", dueAt, now);
    return dueAt;
  }
  throw new Error('Agent tool argument "at" must be a clock time (23:50), a local date and time (2027-01-02T09:00), or one with an offset (2027-01-02T09:00+02:00) or Z (2027-01-02T07:00Z). A date alone names no time.');
}

const pendingList = (sessionId: string): { id: string; wakesAt: string; note: string }[] =>
  listPendingWakeups(sessionId).map(({ id, dueAt, note }: Wakeup) => ({ id, wakesAt: formatLocalIso(dueAt), note }));

/** validate → limits → act. Both tools touch the calling session only and never ask for a confirmation. */
export async function executeWakeupTool(name: string, args: Record<string, unknown>, ctx: AgentToolContext, now: number = Date.now()): Promise<unknown> {
  if (!readAgentToolsEnabledFromDisk()) throw new Error('Agent tools are disabled. Enable "Agent tools" in omp-web Settings (System) first.');
  if (name === "cancel_wakeup") {
    if (args.id === undefined || args.id === null) return { cancelled: false, pending: pendingList(ctx.sourceSessionId) };
    const id = stringArg(args, "id");
    const outcome = cancelWakeup(ctx.sourceSessionId, id, now);
    if (outcome === "not_found") throw new Error(`This session has no pending wake-up ${id}.`);
    if (outcome === "sending") throw new Error(`Wake-up ${id} is being sent right now and cannot be cancelled.`);
    return { cancelled: true, pending: pendingList(ctx.sourceSessionId) };
  }
  if (name !== "wake_me") throw new Error(`Unknown agent tool: ${name}.`);

  // A call omp still holds after a restart is replayed: it answers the wake-up it already made, before anything else is read.
  const existing = findWakeupByRequest(ctx.sourceSessionId, ctx.sourceRequestId);
  if (existing) return { id: existing.id, wakesAt: formatLocalIso(existing.dueAt), ...(existing.sentAt === null ? { in: formatIn(existing.dueAt - now) } : {}), pending: pendingList(ctx.sourceSessionId) };
  const note = stringArg(args, "note");
  if (note.length > MAX_NOTE_CHARS) throw new Error(`Agent tool argument "note" exceeds ${MAX_NOTE_CHARS} characters.`);
  const hasIn = args.in !== undefined && args.in !== null;
  const hasAt = args.at !== undefined && args.at !== null;
  if (hasIn === hasAt) throw new Error('Give exactly one of agent tool arguments "in" and "at".');
  let dueAt: number;
  if (hasIn) {
    const ahead = parseIn(stringArg(args, "in"));
    if (ahead < MIN_AHEAD_MS) throw new Error(`Agent tool argument "in" must be at least a minute. The server's time is now ${formatLocalIso(now)}.`);
    if (ahead > MAX_AHEAD_MS) throw new Error(`Agent tool argument "in" must be at most 366 days. The server's time is now ${formatLocalIso(now)}.`);
    dueAt = now + ahead;
  } else dueAt = parseAt(stringArg(args, "at"), now, { local: ctx.sourceHostId === "local" });
  const added = addWakeup({
    sessionId: ctx.sourceSessionId,
    requestId: ctx.sourceRequestId,
    dueAt,
    note,
    advisor: ctx.advisorSpawned === undefined ? null : ctx.advisorSpawned,
    now,
  });
  if (added.kind === "limit") throw new Error(`This session already has ${MAX_PENDING_PER_SESSION} pending wake-ups, its limit. Cancel one with cancel_wakeup first.`);
  if (added.kind === "daily") throw new Error(`This session has already had ${MAX_SENT_PER_DAY} wake-ups in the last 24 hours, its limit. omp-web refuses new ones until one of them is older than 24 hours.`);
  return { id: added.wakeup.id, wakesAt: formatLocalIso(added.wakeup.dueAt), in: formatIn(added.wakeup.dueAt - now), pending: pendingList(ctx.sourceSessionId) };
}
