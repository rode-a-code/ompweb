// Per-turn duration and token totals for one user turn, computed from the
// transcript messages already in memory. Pure: no new data collection, no
// settings, no API calls.
//
// A "turn" is the anchored range planTranscriptRows hands to
// renderTranscriptGroupRow: the user message at startIndex and every message
// up to (not including) endIndex.
//
// Duration is elapsed time, so it covers waiting, model requests and tool
// execution — not just generation. It is null when either end lacks a
// timestamp, which is the honest answer for imported or live-streaming turns
// that do not carry timestamps yet.
//
// The whole turn runs from the anchor message to the last timestamped message
// in it. A turn with several folds shows each fold its own part instead, so
// the rows never repeat one total: from the previous timestamped message in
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
import type { TranscriptSegment } from "./chat-transcript-plan";
import type { AgentMessage, AssistantMessage } from "./types";

export interface TurnStats {
  /** Elapsed ms of the range, or null when unavailable. */
  durationMs: number | null;
  /** Uncached input tokens, or null when no usage was reported. */
  inputTokens: number | null;
  /** Output tokens, or null when no usage was reported. */
  outputTokens: number | null;
  /** Cache-read tokens, or null when no usage was reported. */
  cacheReadTokens: number | null;
  /** Cache-write tokens, or null when no usage was reported. */
  cacheWriteTokens: number | null;
  /** How many assistant messages reported usage. */
  modelRequestCount: number;
}

/** A finished turn's totals: the turn whole, and each of its folds' own part. */
export interface TurnFoldStats {
  /** One per activity segment of the turn, in segment order. */
  folds: TurnStats[];
  /** The turn from its anchor to its last timestamped message. */
  whole: TurnStats;
}

interface UsageSums {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Assistant messages that reported usage. */
  requests: number;
}

interface FoldScan extends UsageSums {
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

const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 } as const;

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
  sums.cacheRead += readTokens;
  sums.cacheWrite += writeTokens;
  sums.requests += 1;
  return true;
}

/** Totals of a range that ran from `startTs` to `endTs`; a range without both, or that does not advance, has no duration. */
function toStats(startTs: number | undefined, endTs: number | undefined, sums: UsageSums): TurnStats {
  const reported = sums.requests > 0;
  return {
    durationMs: startTs !== undefined && endTs !== undefined && endTs > startTs ? endTs - startTs : null,
    inputTokens: reported ? sums.input : null,
    outputTokens: reported ? sums.output : null,
    cacheReadTokens: reported ? sums.cacheRead : null,
    cacheWriteTokens: reported ? sums.cacheWrite : null,
    modelRequestCount: sums.requests,
  };
}

/**
 * The totals of one turn and of each of its folds, in a single pass over the
 * turn's messages. Every assistant message counts once in the turn: one split
 * over several segments (tool calls and reply text) is its first fold's, and
 * reply text alone belongs to no fold, only to the whole.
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
    if (segment.kind === "text") {
      shown.add(segment.index);
      continue;
    }
    const next = segments[idx + 1];
    const first = segment.pieces[0].index;
    folds.push({
      ...NO_USAGE,
      first,
      limit: next === undefined ? end : next.kind === "text" ? next.index : next.pieces[0].index,
      repeated: shown.has(first),
      pieces: new Set(segment.pieces.map((piece) => piece.index)),
      started: false,
      startTs: undefined,
      endTs: undefined,
    });
    for (const piece of segment.pieces) shown.add(piece.index);
  }

  const whole: UsageSums = { ...NO_USAGE };
  const wholeStartTs = end - start >= 1 ? numericTimestamp(messages[start]) : undefined;
  let wholeEndTs: number | undefined;
  const counted = new Set<number>();
  // The latest timestamp the walk has seen: where the next fold's work began.
  let previousTs = wholeStartTs;
  let foldIdx = 0;
  for (let idx = start; idx < end; idx += 1) {
    const message = messages[idx];
    const ts = numericTimestamp(message);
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
      if (usage !== undefined && fold.pieces.has(idx) && !counted.has(idx)) {
        counted.add(idx);
        addUsage(fold, usage);
      }
    }
    if (ts !== undefined) previousTs = ts;
  }
  return {
    folds: folds.map((fold) => toStats(fold.startTs, fold.endTs, fold)),
    whole: toStats(wholeStartTs, wholeEndTs, whole),
  };
}

/**
 * Short elapsed time for the Process details summary: "45s", "1m 12s",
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
