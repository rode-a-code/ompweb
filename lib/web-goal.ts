/**
 * The web side of omp's native goal mode: what the goal bar shows and what `/goal` does.
 *
 * omp holds a goal in the running process and records it in the session file. The pinned
 * runner does not read it back when it restarts (idle unload, crash), so a goal the file
 * records and the live process does not hold is shown as paused and set again on demand.
 *
 * No React and no I/O: the caller supplies omp through {@link GoalPort}.
 */
import type { RpcGoal, RpcGoalModeState } from "./pi-types";
import { readSessionGoal, type SessionGoal } from "./web-mode-state";

export interface ShownGoal extends SessionGoal {
  /** The session file records it but the running omp does not hold it. */
  lost?: boolean;
}

function readGoalState(value: unknown): SessionGoal | null {
  if (!value || typeof value !== "object") return null;
  const state = value as Partial<RpcGoalModeState>;
  return readSessionGoal(state.goal, state.enabled === true);
}

/** The record of a goal omp says is over. */
function endedGoal(value: unknown): RpcGoal | undefined {
  if (!value || typeof value !== "object") return undefined;
  const goal = value as Partial<RpcGoal>;
  return typeof goal.id === "string" && (goal.status === "complete" || goal.status === "dropped") ? goal as RpcGoal : undefined;
}

/** One session's goal, from omp's live answers and the session file. */
export class GoalView {
  /** undefined: not asked yet; null: no live omp holds a goal; "unsupported": this omp has no goal mode. */
  private live: SessionGoal | null | undefined | "unsupported";
  private file: SessionGoal | null = null;
  /** Goals completed, dropped or replaced: no older file read or poll brings them back. */
  private readonly ended = new Set<string>();
  private sequence = 0;
  private applied = 0;

  /** Call before asking omp, and pass the result with the answer, so an older answer never wins. */
  beginRead(): number {
    return ++this.sequence;
  }

  private setLive(read: number, live: SessionGoal | null | "unsupported"): void {
    if (read <= this.applied) return;
    this.applied = read;
    this.live = live;
  }

  /** A `/state` or `get_state` answer. */
  applyState(read: number, answer: { running?: boolean; state?: object | null }): void {
    if (answer.running === false) this.setLive(read, null);
    else if (!answer.state) return;
    else if (!("goal" in answer.state)) this.setLive(read, "unsupported");
    else this.applyAnswer(read, answer.state.goal);
  }

  /** omp's goal mode state from `get_state` or a `goal` command; returns the goal it holds. */
  applyAnswer(read: number, state: unknown): SessionGoal | null {
    const ended = endedGoal((state as Partial<RpcGoalModeState> | null | undefined)?.goal);
    if (ended) this.ended.add(ended.id);
    const goal = readGoalState(state);
    this.setLive(read, goal);
    return goal;
  }

  /** A `goal_updated` event; returns the goal the first time it is reported complete. */
  applyEvent(event: Record<string, unknown>): RpcGoal | undefined {
    const ended = endedGoal(event.goal);
    const completed = ended?.status === "complete" && !this.ended.has(ended.id) ? ended : undefined;
    if (ended) this.ended.add(ended.id);
    this.applied = ++this.sequence;
    this.live = event.state ? readGoalState(event.state) : readSessionGoal(event.goal, true);
    return completed;
  }

  /** omp could not be asked: fall back to the file unless omp already answered. */
  applyUnreachable(): void {
    if (this.live === undefined) this.live = null;
  }

  /** The `goal` of a session context read from the file; an older host's other shape counts as none. */
  applyFile(goal: unknown): void {
    this.file = readSessionGoal(goal, true);
  }

  forget(id: string): void {
    this.ended.add(id);
  }

  reset(): void {
    this.live = undefined;
    this.file = null;
    this.applied = ++this.sequence;
  }

  shown(): ShownGoal | null {
    const { live, file } = this;
    if (live === undefined || live === "unsupported") return null;
    if (live) return this.ended.has(live.id) ? null : live;
    if (!file || this.ended.has(file.id)) return null;
    return { ...file, status: file.status === "budget-limited" ? file.status : "paused", lost: true };
  }
}

/** A `/goal` action that talks to omp. */
export type GoalOperation =
  | { action: "create"; objective: string }
  | { action: "pause" }
  | { action: "resume" }
  | { action: "drop" };

export type GoalCommand = GoalOperation | { action: "show" } | { action: "budget" } | { action: "usage" };

/** The argument of `/goal`, with the TUI's subcommands. */
export function parseGoalCommand(args: string): GoalCommand {
  const text = args.trim();
  if (!text) return { action: "show" };
  const head = text.split(/\s+/, 1)[0];
  const rest = text.slice(head.length).trim();
  const word = head.toLowerCase();
  if (word === "set") return rest ? { action: "create", objective: rest } : { action: "usage" };
  if (word === "show" || word === "pause" || word === "resume" || word === "drop" || word === "budget") return { action: word };
  return { action: "create", objective: text };
}

/** The goal as the chat's controls see it. */
export interface GoalControls {
  goal: ShownGoal | null;
  /** The bar is folded to its icon in this browser. */
  collapsed: boolean;
  busy: boolean;
  confirmingDrop: boolean;
  /** omp runs on the web server's machine, so its continuation setting can be changed here. */
  local: boolean;
  setCollapsed(collapsed: boolean): void;
  setConfirmingDrop(open: boolean): void;
  run(action: "pause" | "resume" | "drop"): void;
}

export type GoalRefusal = "noActive" | "noPaused" | "noGoal" | "budget" | "busy" | "shell" | "loading";

export class GoalRefusedError extends Error {
  constructor(readonly reason: GoalRefusal) {
    super(reason);
    this.name = "GoalRefusedError";
  }
}

export interface GoalPort {
  /** Sends one `goal` command; resolves with the goal omp holds afterwards. */
  send(command: { op: "get" | "create" | "resume" | "pause" | "drop"; objective?: string; token_budget?: number }): Promise<SessionGoal | null>;
  /** The goal on screen, when the running omp does not hold it. */
  lost(): ShownGoal | null;
  /** Never show this goal again. */
  forget(id: string): void;
  /** Refuses (throws) when a turn would be needed and none can be sent now. Ask before changing omp's goal. */
  assertSendable(): Promise<void>;
  turnRunning(): Promise<boolean>;
  /** Right after a goal was set while idle: whether omp starts its turn by itself (`rpc` continuation). */
  continuesByItself(): Promise<boolean>;
  sendObjective(objective: string): Promise<void>;
  abort(): Promise<void>;
}

/** Exactly one turn for a goal set while idle: omp's own, else the objective as the user's message. */
async function startGoalTurn(port: GoalPort, objective: string): Promise<void> {
  if (!await port.continuesByItself()) await port.sendObjective(objective);
}

export async function createGoal(port: GoalPort, objective: string): Promise<void> {
  await port.assertSendable();
  const current = await port.send({ op: "get" });
  const lost = current ? null : port.lost();
  if (current) {
    await port.send({ op: "drop" });
    port.forget(current.id);
  }
  // Read last: a turn may have ended while the old goal was dropped.
  const running = await port.turnRunning();
  await port.send({ op: "create", objective });
  if (lost) port.forget(lost.id);
  if (!running) await startGoalTurn(port, objective);
}

export async function pauseGoal(port: GoalPort): Promise<void> {
  const current = await port.send({ op: "get" });
  if (!current || current.status === "paused") throw new GoalRefusedError("noActive");
  await port.send({ op: "pause" });
}

export async function resumeGoal(port: GoalPort): Promise<void> {
  const current = await port.send({ op: "get" });
  const goal = current ?? port.lost();
  if (!goal) throw new GoalRefusedError("noPaused");
  if (goal.status === "budget-limited") throw new GoalRefusedError("budget");
  if (current) {
    if (current.status !== "paused") throw new GoalRefusedError("noPaused");
    await port.assertSendable();
    const running = await port.turnRunning();
    const resumed = await port.send({ op: "resume" });
    if (!running && resumed?.status === "active") await startGoalTurn(port, resumed.objective);
    return;
  }
  // omp lost it: set the same objective again with what is left of the budget.
  const budget = goal.tokenBudget === undefined ? undefined : goal.tokenBudget - goal.tokensUsed;
  if (budget !== undefined && budget <= 0) throw new GoalRefusedError("budget");
  await port.assertSendable();
  const running = await port.turnRunning();
  await port.send({ op: "create", objective: goal.objective, ...(budget === undefined ? {} : { token_budget: budget }) });
  port.forget(goal.id);
  if (!running) await startGoalTurn(port, goal.objective);
}

export async function dropGoal(port: GoalPort): Promise<void> {
  const current = await port.send({ op: "get" });
  if (current) {
    await port.send({ op: "drop" });
    port.forget(current.id);
    return;
  }
  const lost = port.lost();
  if (!lost) throw new GoalRefusedError("noGoal");
  // Only omp writes the session file, so it has to hold the goal again to record the end of it.
  // Mid-turn that would feed the goal to the running turn.
  if (await port.turnRunning()) throw new GoalRefusedError("busy");
  const restored = await port.send({ op: "create", objective: lost.objective });
  // omp may be starting a turn for it: abort at once, so none runs.
  await port.abort();
  await port.send({ op: "drop" });
  port.forget(lost.id);
  if (restored) port.forget(restored.id);
}
