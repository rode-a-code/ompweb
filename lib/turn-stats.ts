// Per-turn duration and token totals for one user turn, computed from the
// transcript messages already in memory. Pure: no new data collection, no
// settings, no API calls.
//
// A "turn" is one range splitTurns returns: its first message (the user prompt,
// compaction summary or continuation that starts it) at startIndex and every
// message up to (not including) endIndex.
//
// Duration is elapsed time, so it covers waiting, model requests and tool
// execution — not just generation. It is null when either end lacks a
// timestamp, which is the honest answer for imported or live-streaming turns
// that do not carry timestamps yet.
//
// The whole turn runs from the anchor message to the last timestamped message
// in it. Each activity row shows the time of its own part instead, so the rows
// never repeat one total: from the previous timestamped message in
// the turn (the fold's own message, when an earlier segment already showed its
// reply text) to the last timestamped message the fold owns — its pieces and
// the tool results after them, up to the next segment.
//
// Token totals sum the provider-reported `usage` of assistant messages, so a
// turn with several model requests (tool calls) counts all of them, not only
// the final response. This follows the same accounting as usage-service.ts:
// `input` and `cacheRead` are separate additive fields, so cached input is not
// counted twice. That convention holds for the providers omp-web records
// today; a provider whose `input` already includes cached tokens would need
// provider-specific handling, which this module cannot detect from the data —
// see the #392 follow-up, not this slice.
//
// A usage record only counts when it reports a positive token total, mirroring
// usage-service.ts: a present-but-empty record must not turn into a
// "0 in · 0 out · 0 cached" line. When no record counts, the token totals are
// null (unavailable), never zero.
//
// The cost is the `usage.cost.total` of the same records: what the agent's own
// requests in the turn cost, not what its subagents spent. It is the sum of the
// positive ones, and null when a counted record carries none, never $0.00.
import { isMountNotice, type TranscriptSegment } from "./chat-transcript-plan";
import type { AgentMessage, AssistantMessage } from "./types";

export interface TurnStats {
  /** Elapsed ms of the range, or null when unavailable. */
  durationMs: number | null;
  /** Uncached input tokens, or null when no usage was reported. */
  inputTokens: number | null;
  /** Output tokens, or null when no usage was reported. */
  outputTokens: number | null;
  /** How many assistant messages reported usage. */
  modelRequestCount: number;
  /** The cost of the agent's own requests in the range (subagents not included), or null when none reported one. */
  cost: number | null;
}

/** A turn's totals: the turn whole, and how long each of its folds took. */
export interface TurnFoldStats {
  /** One per activity segment of the turn, in segment order: its elapsed ms, or null when unavailable. */
  folds: (number | null)[];
  /** The turn from its anchor to its last timestamped message. */
  whole: TurnStats;
}

interface UsageSums {
  input: number;
  output: number;
  /** Assistant messages that reported usage. */
  requests: number;
  cost: number;
  /** Assistant messages that reported a positive cost. */
  priced: number;
}

interface FoldScan {
  /** Index of the fold's first piece. */
  first: number;
  /** The fold owns the messages before this one (tool results under its calls). */
  limit: number;
  /** An earlier segment already showed the first piece's message. */
  repeated: boolean;
  pieces: Set<number>;
  /** The walk reached the fold and set where its work began. */
  started: boolean;
  startTs: number | undefined;
  endTs: number | undefined;
}

function numericTimestamp(message: AgentMessage): number | undefined {
  // Imported and hand-edited files may carry anything: only a finite number is a time.
  const ts: unknown = message.timestamp;
  return typeof ts === "number" && Number.isFinite(ts) ? ts : undefined;
}

function positiveNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Adds a usage record that reports a positive token total; false when it does not count. */
function addUsage(sums: UsageSums, usage: AssistantMessage["usage"]): boolean {
  if (!usage) return false;
  const inTokens = positiveNumber(usage.input);
  const outTokens = positiveNumber(usage.output);
  const readTokens = positiveNumber(usage.cacheRead);
  const writeTokens = positiveNumber(usage.cacheWrite);
  if (inTokens + outTokens + readTokens + writeTokens <= 0) return false;
  sums.input += inTokens;
  sums.output += outTokens;
  sums.requests += 1;
  const total: unknown = usage.cost?.total;
  if (typeof total === "number" && Number.isFinite(total) && total > 0) {
    sums.cost += total;
    sums.priced += 1;
  }
  return true;
}

/** A range without both ends, or that does not advance, has no duration. */
function elapsed(startTs: number | undefined, endTs: number | undefined): number | null {
  return startTs !== undefined && endTs !== undefined && endTs > startTs ? endTs - startTs : null;
}

/** Totals of a range that ran from `startTs` to `endTs`. */
function toStats(startTs: number | undefined, endTs: number | undefined, sums: UsageSums): TurnStats {
  const reported = sums.requests > 0;
  return {
    durationMs: elapsed(startTs, endTs),
    inputTokens: reported ? sums.input : null,
    outputTokens: reported ? sums.output : null,
    modelRequestCount: sums.requests,
    cost: sums.priced > 0 ? sums.cost : null,
  };
}

/**
 * The totals of one turn and the duration of each of its folds, in a single
 * pass over the turn's messages. A message split over several segments (tool
 * calls and reply text) is timed by its folds; reply text alone belongs to none.
 */
export function summarizeTurnFolds(
  messages: AgentMessage[],
  startIndex: number,
  endIndex: number,
  segments: TranscriptSegment[],
): TurnFoldStats {
  const start = Math.max(0, startIndex);
  const end = Math.min(messages.length, Math.max(start, endIndex));
  const folds: FoldScan[] = [];
  const shown = new Set<number>();
  for (let idx = 0; idx < segments.length; idx += 1) {
    const segment = segments[idx];
    if (segment.kind !== "activity") {
      shown.add(segment.index);
      continue;
    }
    const next = segments[idx + 1];
    const first = segment.pieces[0].index;
    folds.push({
      first,
      limit: next === undefined ? end : next.kind === "activity" ? next.pieces[0].index : next.index,
      repeated: shown.has(first),
      pieces: new Set(segment.pieces.map((piece) => piece.index)),
      started: false,
      startTs: undefined,
      endTs: undefined,
    });
    for (const piece of segment.pieces) shown.add(piece.index);
  }

  const whole: UsageSums = { input: 0, output: 0, requests: 0, cost: 0, priced: 0 };
  const wholeStartTs = end - start >= 1 ? numericTimestamp(messages[start]) : undefined;
  let wholeEndTs: number | undefined;
  // The latest timestamp the walk has seen: where the next fold's work began.
  let previousTs = wholeStartTs;
  let foldIdx = 0;
  for (let idx = start; idx < end; idx += 1) {
    const message = messages[idx];
    // omp writes this note right before the next prompt, however long after the turn ended.
    const ts = isMountNotice(message) ? undefined : numericTimestamp(message);
    if (idx > start && ts !== undefined && (wholeEndTs === undefined || ts > wholeEndTs)) wholeEndTs = ts;
    const usage = message.role === "assistant" ? message.usage : undefined;
    if (usage !== undefined) addUsage(whole, usage);
    // A piece of a split message sits at its fold's limit: it is still that fold's.
    while (foldIdx < folds.length && idx >= folds[foldIdx].limit && !folds[foldIdx].pieces.has(idx)) foldIdx += 1;
    const fold = folds[foldIdx];
    if (fold !== undefined && idx >= fold.first) {
      // A fold whose first piece's message an earlier segment showed (or an earlier fold of the same message took)
      // begins at that message's own timestamp; any other begins after the previous timestamped message.
      if (!fold.started) {
        fold.started = true;
        fold.startTs = fold.repeated ? (numericTimestamp(messages[fold.first]) ?? previousTs) : previousTs;
      }
      if (ts !== undefined && (fold.endTs === undefined || ts > fold.endTs)) fold.endTs = ts;
    }
    if (ts !== undefined) previousTs = ts;
  }
  return {
    folds: folds.map((fold) => elapsed(fold.startTs, fold.endTs)),
    whole: toStats(wholeStartTs, wholeEndTs, whole),
  };
}

/**
 * Short elapsed time for the turn header, activity and status rows: "45s", "1m 12s",
 * "2h 3m". Sub-second turns show nothing, matching formatDuration: a
 * duration that short is noise in a summary line.
 */
export function formatTurnDuration(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 1_000) return null;
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) {
    const seconds = totalSeconds % 60;
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}
