import type { MessageOrigin } from "../message-origin";
import { deliveryOf, type Delivery } from "../github/watcher";
import { onHostHello } from "../hosts/hub";
import { readAgentToolsEnabledFromDisk } from "../web-settings";
import {
  claimWakeup,
  closeWakeupStore,
  dueWakeups,
  markWakeupSent,
  nextFutureDueAt,
  onWakeupStoreChange,
  releaseWakeup,
  removeSessionWakeups,
  renewWakeup,
  renameSessionWakeups,
  storeVersion,
  sweepWakeups,
  type Claim,
  type Wakeup,
} from "./store";
import { formatLocalIso } from "./tools";

/**
 * Server-only timer behind the wake-up tools (lib/wakeups/tools.ts): each due row goes into its session's message
 * outbox, so the note starts a new turn whether the session's omp runs or was stopped. Two omp-web servers may
 * share the store: a row is claimed before it is sent, and every tick tells this server's pages what the other
 * server changed.
 */

/** No tick is ever further away than this: it covers the other server's changes, a changed clock and a machine that slept. */
const CEILING_MS = 60_000;
/** A row still due after a send attempt (its host offline, the outbox full, another server sending it) waits this long. */
const RETRY_MS = 30_000;
/** Sent later than this, the note says so. */
const LATE_MS = 5 * 60_000;

export interface WakeupDeps {
  now?: () => number;
  /** Runs `fn` after `ms`; the returned function cancels it. */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** Whether the session's host takes a message now; "gone" when no host has the session any more. */
  reachable?: (sessionId: string) => Promise<boolean | "gone">;
  deliver?: (sessionId: string, wakeup: Wakeup, message: string, origin: MessageOrigin) => Promise<Delivery>;
}

interface RunnerState {
  deps: Required<WakeupDeps>;
  stopped: boolean;
  /** The pass under way, so ticks and pokes join it instead of starting a second. */
  inflight?: Promise<void>;
  /** The rows the last pass tried and left pending (their host was offline, the outbox was full): the next pass waits RETRY_MS for them. */
  tried: Set<string>;
  /** Rows due now that no pass has tried yet (one triggered early during a pass): the next pass runs at once. */
  dueUntouched: boolean;
  cancel?: () => void;
  detach: (() => void)[];
  /** The store as last seen: undefined before the first tick, null while there is no store file. */
  observed?: { db: object; version: number } | null;
}

declare global {
  var __ompWakeups: RunnerState | undefined;
}

const warn = (what: string, error: unknown) => console.warn(`[omp-web] wake-ups: ${what}: ${error instanceof Error ? error.message : String(error)}`);

/** The note as the session receives it: the header omp-web owns (lib/message-origin.ts `splitOriginHeader` knows its shape), then the agent's own note. */
export function formatWakeupMessage(wakeup: Wakeup, now: number): string {
  const set = new Date(wakeup.createdAt);
  const sentences = ["Sent by omp-web, not typed by the user."];
  if (now - wakeup.dueAt > LATE_MS) sentences.push(`omp-web could not send it on time; it is now ${formatLocalIso(now)}.`);
  if (wakeup.early && now < wakeup.dueAt) sentences.push(`The user triggered it early, at ${formatLocalIso(now)}.`);
  const setDate = `${set.getFullYear()}-${String(set.getMonth() + 1).padStart(2, "0")}-${String(set.getDate()).padStart(2, "0")}`;
  const setClock = `${String(set.getHours()).padStart(2, "0")}:${String(set.getMinutes()).padStart(2, "0")}`;
  return `[Wake-up you set for yourself on ${setDate} at ${setClock}, due ${formatLocalIso(wakeup.dueAt)}. ${sentences.join(" ")}]\n\n${wakeup.note}`;
}

export function wakeupOrigin(wakeup: Wakeup, now: number): MessageOrigin {
  return {
    v: 1,
    kind: "wakeup",
    sentAt: new Date(now).toISOString(),
    wakeup: {
      id: wakeup.id,
      dueAt: new Date(wakeup.dueAt).toISOString(),
      setAt: new Date(wakeup.createdAt).toISOString(),
      ...(wakeup.early ? { early: true } : {}),
    },
  };
}

const defaultSchedule: Required<WakeupDeps>["schedule"] = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

// Lazy: message-outbox and api-utils pull in rpc-manager, which loads the agent tools that load this module's sibling.
async function defaultReachable(sessionId: string): Promise<boolean | "gone"> {
  const { resolveSessionHostOr404, hostOfflineResponse } = await import("../api-utils");
  const resolved = await resolveSessionHostOr404(sessionId);
  // A 404 is proven absence across every host; any other answer is an offline host or lists that could not be asked.
  if ("response" in resolved) return resolved.response.status === 404 ? "gone" : false;
  return hostOfflineResponse(resolved.host) === null;
}

async function defaultDeliver(sessionId: string, wakeup: Wakeup, message: string, origin: MessageOrigin): Promise<Delivery> {
  const { runOutboxCommand, outboxScope, WAKEUP_OUTBOX_OWNER } = await import("../message-outbox");
  // The entry id is stable: a send the server crashed after is answered by the outbox, not repeated.
  // The stored advisor flag only decides a cold start: the outbox asks a live child for its own (lib/message-outbox.ts `deliver`).
  // A throw is left to `send`: the outbox may hold the entry although it did not answer.
  return deliveryOf(await runOutboxCommand(sessionId, { type: "outbox_add", id: `wake-${wakeup.id}`, scope: outboxScope(), mode: "prompt", message }, wakeup.advisor === 1, WAKEUP_OUTBOX_OWNER, origin));
}

function notifyChanged(): void {
  // In-process only: the other server's pages hear of its own changes.
  void import("../rpc-manager")
    .then(({ notifyRunningChange }) => notifyRunningChange({ refreshSessionList: true }))
    .catch((error) => warn("the session list was not refreshed", error));
}

/**
 * One claimed row, held by `claim`. The claim is renewed right before the send and the row is skipped when the token
 * no longer holds it: a cancel that landed while the host was asked (or after a clock jump) is honoured. Once the
 * outbox may hold the entry, the claim is never released by hand: it expires, and the next tick asks the outbox
 * again, which answers a repeated entry id from its receipt. `tried` collects the rows left pending and cancellable.
 */
async function send(state: RunnerState, wakeup: Wakeup, claim: Claim, tried: Set<string>): Promise<void> {
  let reachable: boolean | "gone";
  try {
    reachable = await state.deps.reachable(wakeup.sessionId);
  } catch (error) {
    warn(`the host of ${wakeup.sessionId} could not be asked for wake-up ${wakeup.id}`, error);
    releaseWakeup(wakeup.id, claim);
    tried.add(wakeup.id);
    return;
  }
  if (reachable === "gone") {
    removeSessionWakeups(wakeup.sessionId);
    return;
  }
  // Offline or unknown: the row stays pending and cancellable, due again on a later tick.
  if (!reachable || state.stopped || !readAgentToolsEnabledFromDisk()) {
    releaseWakeup(wakeup.id, claim);
    tried.add(wakeup.id);
    return;
  }
  const now = state.deps.now();
  const renewed = renewWakeup(wakeup.id, claim, now);
  if (!renewed) return;
  try {
    const outcome = await state.deps.deliver(wakeup.sessionId, wakeup, formatWakeupMessage(wakeup, now), wakeupOrigin(wakeup, now));
    if (outcome === "ok") markWakeupSent(wakeup.id, state.deps.now());
    else if (outcome === "gone") removeSessionWakeups(wakeup.sessionId);
    else if (outcome === "retry") {
      releaseWakeup(wakeup.id, renewed);
      tried.add(wakeup.id);
    } else {
      // A refusal a retry cannot fix: keeping the row would ask the outbox again on every tick.
      console.warn(`[omp-web] wake-ups: the outbox of ${wakeup.sessionId} refused wake-up ${wakeup.id} (${outcome.rejected}); it will not be sent`);
      markWakeupSent(wakeup.id, state.deps.now());
    }
  } catch (error) {
    // The outbox may already hold the entry: the claim stays until it expires, so a cancel cannot promise the row is off.
    warn(`wake-up ${wakeup.id} of ${wakeup.sessionId} was not sent`, error);
  }
}

/** One look at the store: sends what is due. False when it stopped before the end of its due list (Agent tools off, stopped meanwhile). */
async function pass(state: RunnerState): Promise<boolean> {
  // Another server's writes, or a store it created: this server's pages learn of them here.
  const seen = storeVersion();
  const before = state.observed;
  if (before !== undefined && (before === null || seen === undefined || before.db !== seen.db || before.version !== seen.version)) notifyChanged();
  state.observed = seen ?? null;
  sweepWakeups(state.deps.now());
  state.tried.clear();
  if (!readAgentToolsEnabledFromDisk()) return false;
  for (const wakeup of dueWakeups(state.deps.now())) {
    if (state.stopped || !readAgentToolsEnabledFromDisk()) return false;
    const claim = claimWakeup(wakeup.id, state.deps.now());
    if (claim) await send(state, wakeup, claim, state.tried);
  }
  return true;
}

/**
 * From the store after a pass or a change: what is due now, and whether a pass already tried it. `untried` is for
 * a pass that stopped before the end of its due list, or never reached it (a store error): every due row then counts
 * as tried, so the timer waits RETRY_MS instead of starting pass after pass over the same rows.
 */
function refreshDue(state: RunnerState, now: number, untried = false): void {
  const due = dueWakeups(now);
  state.dueUntouched = !untried && due.some((wakeup) => !state.tried.has(wakeup.id));
  state.tried = new Set(due.map((wakeup) => wakeup.id).filter((id) => untried || state.tried.has(id)));
}

/** Arms the timer from the same clock read the due list was read with: a row that becomes due in between is neither due nor future. */
function arm(state: RunnerState, now: number): void {
  state.cancel?.();
  state.cancel = undefined;
  if (state.stopped) return;
  let delay = CEILING_MS;
  try {
    const future = nextFutureDueAt(now);
    if (future !== null) delay = Math.min(future - now, CEILING_MS);
    // A row a pass left pending waits RETRY_MS, but never past a row that becomes due sooner; an untouched due row goes now.
    if (state.dueUntouched) delay = 0;
    else if (state.tried.size > 0) delay = Math.min(delay, RETRY_MS);
  } catch (error) {
    warn("the next wake-up could not be read", error);
  }
  try {
    state.cancel = state.deps.schedule(() => {
      state.cancel = undefined;
      fire(state);
    }, delay);
  } catch (error) {
    warn("the next tick could not be scheduled", error);
  }
}

/** One pass at a time, joined by whatever asks meanwhile; nothing it starts escapes as a rejection (one would exit the server). */
function runPass(state: RunnerState): Promise<void> {
  if (state.stopped) return Promise.resolve();
  if (state.inflight) return state.inflight;
  const done = (async () => {
    let complete = false;
    try {
      complete = await pass(state);
    } catch (error) {
      warn("tick failed", error);
    } finally {
      state.inflight = undefined;
      const now = state.deps.now();
      try {
        refreshDue(state, now, !complete);
      } catch (error) {
        state.dueUntouched = false;
        warn("the due wake-ups could not be read", error);
      }
      arm(state, now);
    }
  })();
  state.inflight = done;
  return done;
}

const fire = (state: RunnerState): void => {
  void runPass(state);
};

/** After a store change: this server's pages refresh their session lists, and a due row goes out at once. */
export function pokeWakeups(): void {
  const state = globalThis.__ompWakeups;
  if (!state || state.stopped) return;
  notifyChanged();
  // A pass under way re-reads the store when it ends; a row it has not seen is sent by the pass that follows at once.
  if (!state.inflight) {
    const now = state.deps.now();
    try {
      refreshDue(state, now);
    } catch (error) {
      warn("the due wake-ups could not be read", error);
    }
    arm(state, now);
  }
}

/** One pass now, to its end (the one under way when there is); the timer goes on from there. */
export async function tickWakeups(): Promise<void> {
  const state = globalThis.__ompWakeups;
  if (state) await runPass(state);
}

export function startWakeups(deps: WakeupDeps = {}): void {
  if (globalThis.__ompWakeups) return;
  const state: RunnerState = {
    deps: { now: deps.now ?? Date.now, schedule: deps.schedule ?? defaultSchedule, reachable: deps.reachable ?? defaultReachable, deliver: deps.deliver ?? defaultDeliver },
    stopped: false,
    tried: new Set(),
    dueUntouched: false,
    detach: [],
  };
  globalThis.__ompWakeups = state;
  const now = state.deps.now();
  try {
    refreshDue(state, now);
  } catch (error) {
    // A store that cannot be opened now must not leave the runner without a timer: each tick tries again.
    warn("the due wake-ups could not be read", error);
  }
  state.detach.push(onWakeupStoreChange(pokeWakeups));
  process.once("exit", stopWakeups);
  // Lazy for the same reason as the defaults: rpc-manager loads the agent tools that load this module's sibling.
  void import("../rpc-manager")
    .then(({ onSessionMove }) => {
      if (state.stopped) return;
      state.detach.push(onSessionMove((from, to) => {
        try {
          renameSessionWakeups(from, to);
        } catch (error) {
          warn(`wake-ups of ${from} did not follow the move`, error); // rpc-manager calls listeners unguarded
        }
      }));
    })
    .catch((error) => warn("session moves are not followed", error));
  // A host back online takes the rows that waited for it.
  state.detach.push(onHostHello(() => {
    if (globalThis.__ompWakeups === state) fire(state);
  }));
  arm(state, now);
}

export function stopWakeups(): void {
  const state = globalThis.__ompWakeups;
  if (!state) return;
  state.stopped = true;
  state.cancel?.();
  for (const detach of state.detach) detach();
  process.off("exit", stopWakeups);
  globalThis.__ompWakeups = undefined;
  closeWakeupStore();
}
