import type { AgentMessage, CustomMessage } from "./types";

/**
 * The live end of a chat: the messages omp has finished but the saved transcript does not hold yet, and which turns a
 * running agent still keeps open.
 */

// A custom message is stamped again when omp writes it, so only its time window, type and text identify it.
const SAVE_SKEW_MS = 60_000;

function textOf(message: AgentMessage): string {
  const content = "content" in message ? message.content : undefined;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((block) => (block?.type === "text" ? block.text : "")).join("") : "";
}

/** Whether `saved` is the transcript's copy of a message omp finished streaming. */
function isSavedCopy(finished: AgentMessage, saved: AgentMessage): boolean {
  if (finished.role === "assistant") return saved.role === "assistant" && saved.timestamp === finished.timestamp;
  return finished.role === "custom" && saved.role === "custom"
    && (saved as CustomMessage).customType === (finished as CustomMessage).customType
    && Math.abs((saved.timestamp ?? 0) - (finished.timestamp ?? 0)) < SAVE_SKEW_MS
    && textOf(saved) === textOf(finished);
}

/**
 * The finished messages the saved transcript may still receive, in order; the same array when that is all of them.
 * omp saves in the order messages finish and leaves some out (an error turn it retries, a refusal), so one the
 * transcript has a later reply than is given up. A message without a timestamp cannot be matched, so it counts as saved.
 */
export function unsavedMessages(finished: AgentMessage[], saved: readonly AgentMessage[]): AgentMessage[] {
  if (finished.length === 0) return finished;
  const taken = new Set<AgentMessage>();
  // Replies are generated one at a time, so their stamps order them; a prompt is stamped when it is typed.
  const lastReply = saved.findLast((message) => message.role === "assistant")?.timestamp ?? 0;
  const left = finished.filter((message) => {
    if (message.timestamp === undefined) return false;
    // The copy, when there is one, is near the end of the transcript.
    for (let i = saved.length - 1; i >= 0; i -= 1) {
      if (!taken.has(saved[i]) && isSavedCopy(message, saved[i])) {
        taken.add(saved[i]);
        return false;
      }
    }
    return message.timestamp > lastReply;
  });
  return left.length === finished.length ? finished : left;
}

/** A prompt omp took, by omp's stamp, and the finished messages that were still unsaved then. */
export interface PromptArrival {
  timestamp: number;
  after: readonly AgentMessage[];
}

/**
 * The saved transcript with the run's unsaved and streaming messages where they belong: by time, except that a reply
 * finished before a prompt arrived goes before that prompt (a steer is stamped when it is typed, often before the
 * reply it waits for). `barrier` is the prompt this tab showed before omp echoed it (its clock, not omp's): nothing
 * moves before it by time.
 */
export function withLiveMessages(
  messages: AgentMessage[],
  entryIds: string[],
  unsaved: AgentMessage[],
  streaming: AgentMessage | null,
  barrier?: AgentMessage | null,
  prompts: readonly PromptArrival[] = [],
): { messages: AgentMessage[]; entryIds: string[] } {
  const pending = unsavedMessages(unsaved, messages);
  if (pending.length === 0 && !streaming) return { messages, entryIds };
  const merged = messages.slice();
  const ids = merged.map((_, i) => entryIds[i] ?? "");
  for (const message of streaming ? [...pending, streaming] : pending) {
    const overtaken = prompts.find((prompt) => prompt.after.includes(message));
    // Only a prompt still without an entry id is one the transcript has not placed itself.
    let at = overtaken
      ? merged.findIndex((other, i) => !ids[i] && (other.role === "user" || other.role === "custom") && other.timestamp === overtaken.timestamp)
      : -1;
    if (at < 0) {
      at = merged.length;
      const time = message.timestamp;
      while (time !== undefined && at > 0 && merged[at - 1] !== barrier && (merged[at - 1].timestamp ?? 0) > time) at -= 1;
    }
    merged.splice(at, 0, message);
    ids.splice(at, 0, "");
  }
  return { messages: merged, entryIds: ids };
}

/** When the first prompt on its way to omp was sent, or null: the chat shows a run from Send, ahead of `agent_start`.
 * A browser entry still waiting for its first leg (no connection, a retry, behind an earlier message) is not a run:
 * its own bubble says what it waits for, not "waiting for model". */
export function sendingSince(held: readonly { mode: string; state: string; createdAt: number; stage?: { phase: string } }[]): number | null {
  const prompt = held.find((message) => message.mode === "prompt" && message.state !== "failed" && message.state !== "waiting_host"
    && message.stage?.phase !== "queued" && message.stage?.phase !== "connecting" && message.stage?.phase !== "waiting");
  return prompt ? prompt.createdAt : null;
}

/** Which turns are folded away, decided when a run starts and ends. */
export interface FoldState {
  /** A run is on, or its last messages are not saved yet. */
  open: boolean;
  /** Keys of the turns that were finished when the open run began. */
  finished: ReadonlySet<string>;
  /** Keys of turns that stay unfolded for this mount: their run ended while the reader was elsewhere. */
  kept: ReadonlySet<string>;
}

export const INITIAL_FOLD_STATE: FoldState = { open: false, finished: new Set(), kept: new Set() };

/** Index of the first turn of the open run: every turn after the last one finished before it. */
export function currentRunStart(state: FoldState, turnKeys: readonly string[]): number {
  if (!state.open) return turnKeys.length;
  return turnKeys.findLastIndex((key) => state.finished.has(key)) + 1;
}

/**
 * Follow the run opening and closing. A run this chat attaches to owns the unfinished turns at the end; one that
 * starts now owns only a prompt still awaiting its reply, not a turn left unfinished before it (omp was killed).
 * Both own every turn added later. When the run closes, those turns fold, unless the reader is away from the end or
 * selecting text: then they stay open.
 */
export function nextFoldState(
  state: FoldState,
  input: {
    open: boolean;
    turnKeys: readonly string[];
    /** The run was already going when this chat learned of it. */
    attached: boolean;
    isUnfinished: (turn: number) => boolean;
    isAwaitingReply: (turn: number) => boolean;
    readerAway: () => boolean;
  },
): FoldState {
  const { open, turnKeys, attached, isUnfinished, isAwaitingReply, readerAway } = input;
  if (open === state.open) return state;
  if (open) {
    let first = turnKeys.length;
    if (attached) while (first > 0 && isUnfinished(first - 1)) first -= 1;
    else if (first > 0 && isAwaitingReply(first - 1)) first -= 1;
    return { open, finished: new Set(turnKeys.slice(0, first)), kept: state.kept };
  }
  const kept = readerAway()
    ? new Set([...state.kept, ...turnKeys.slice(currentRunStart(state, turnKeys))])
    : state.kept;
  return { open, finished: new Set(), kept };
}
