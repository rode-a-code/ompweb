"use client";

import { useState, type ReactNode } from "react";
import { ChevronDown, Layers } from "lucide-react";
import type { AgentMessage, AssistantContentBlock, AssistantMessage } from "@/lib/types";
import { useI18n } from "@/lib/i18n";
import type { ActivityPiece, TranscriptRow } from "@/lib/chat-transcript-plan";
import { formatTokens } from "@/lib/subagent-format";
import { formatTurnDuration, summarizeTurnFolds, type TurnStats } from "@/lib/turn-stats";

/** Renders one committed message, optionally as a partial/overridden view under its own key prefix. */
export type RenderMessage = (idx: number, options?: {
  attachRef?: boolean;
  keyPrefix?: string;
  messageOverride?: AgentMessage;
  showTimestamp?: boolean;
  sourceBlockIndices?: number[];
  /** An earlier reply of the same turn already named this model. */
  hideModelLabel?: boolean;
  /** Not the turn's last reply: its action bar waits for hover, focus or a tap. */
  revealActions?: boolean;
}) => ReactNode;

/** A planned user turn: the user message plus its text and activity segments. */
export type TranscriptGroupRow = Extract<TranscriptRow, { kind: "group" }>;

/** What `renderTranscriptGroupRow` needs from `CommittedTranscript`. */
export interface TranscriptGroupRowContext {
  messages: AgentMessage[];
  renderMessage: RenderMessage;
  /** Render every message of the turn as its own row, nothing folded (the running turn with tool activity shown). */
  flat: boolean;
  messageRefs: React.RefObject<(HTMLDivElement | null)[]>;
  visibleRefIndexByMessage: Map<number, number>;
}

function withAssistantBlocks(
  message: AssistantMessage,
  content: AssistantContentBlock[],
  options: { omitUsage?: boolean } = {},
): AssistantMessage {
  const next = { ...message, content };
  if (options.omitUsage) next.usage = undefined;
  return next;
}

/** Duration and token totals for a summary line. Either part is omitted when its data is unavailable (#392): a
 *  missing timestamp or missing usage never renders as zero. */
function turnStatsParts(stats: TurnStats | null | undefined, t: (key: string, vars?: Record<string, string | number>) => string): string[] {
  const parts: string[] = [];
  const duration = formatTurnDuration(stats?.durationMs ?? null);
  if (duration) parts.push(duration);
  if (stats && stats.inputTokens !== null) {
    parts.push(t("chatWindow.turnTokens", {
      input: formatTokens(stats.inputTokens) ?? "0",
      output: formatTokens(stats.outputTokens ?? 0) ?? "0",
      cached: formatTokens(stats.cacheReadTokens ?? 0) ?? "0",
    }));
  }
  return parts;
}

function ProcessDetailsGroup({ messageCount, toolCallCount, turnStats, children }: { messageCount: number; toolCallCount: number; turnStats?: TurnStats | null; children: () => ReactNode }) {
  const { t, tn } = useI18n();
  const [expanded, setExpanded] = useState(false);
  // A finished turn folds to one summary row ("Completed N steps · M tool
  // calls"); the final reply stays expanded above it. Live turns stay flat.
  const parts = [tn("chatWindow.completedSteps", messageCount)];
  if (toolCallCount > 0) parts.push(tn("chatWindow.toolCallCount", toolCallCount));
  parts.push(...turnStatsParts(turnStats, t));

  return (
    <div style={{ marginBottom: 4 }}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="process-details-toggle"
        title={expanded ? t("chatWindow.collapseProcessDetails") : t("chatWindow.expandProcessDetails")}
      >
        <Layers
          size={12}
          strokeWidth={1.8}
          aria-hidden="true"
          style={{ flexShrink: 0, color: "var(--accent)" }}
        />
        <ChevronDown
          size={12}
          strokeWidth={1.8}
          aria-hidden="true"
          style={{
            flexShrink: 0,
            transform: expanded ? "rotate(180deg)" : "none",
            transition: "transform var(--dur-fast) var(--ease-out-warm)",
          }}
        />
        <span className="process-details-label">
          {parts.join(" · ")}
        </span>
      </button>
      {expanded && (
        <div style={{ marginTop: 3 }}>
          {children()}
        </div>
      )}
    </div>
  );
}

/** The whole turn's duration and tokens, once, under the folds that each show their own part. */
function WholeTurnStats({ stats }: { stats: TurnStats }) {
  const { t } = useI18n();
  const parts = turnStatsParts(stats, t);
  if (parts.length === 0) return null;
  return <div className="turn-whole-stats">{t("chatWindow.wholeTurn")}: {parts.join(" · ")}</div>;
}

/** Render a folded activity run exactly as it streamed: one entry per piece, never merged across messages. */
export function renderActivityPieces(messages: AgentMessage[], pieces: ActivityPiece[], renderMessage: RenderMessage): ReactNode[] {
  return pieces.map((piece, pieceIdx) => {
    if (!piece.blocks) return renderMessage(piece.index, { attachRef: false, keyPrefix: "activity" });
    const msg = messages[piece.index] as AssistantMessage;
    return renderMessage(piece.index, {
      attachRef: false,
      keyPrefix: `activity-${pieceIdx}`,
      messageOverride: { ...withAssistantBlocks(msg, piece.blocks, { omitUsage: true }), errorMessage: undefined },
      showTimestamp: false,
      sourceBlockIndices: piece.blocks.map((block) => msg.content.indexOf(block)),
    });
  });
}

/** Render one user turn as keyed transcript entries for `CommittedTranscript`'s row list. */
export function renderTranscriptGroupRow(row: TranscriptGroupRow, { messages, renderMessage, flat, messageRefs, visibleRefIndexByMessage }: TranscriptGroupRowContext): ReactNode[] {
  const { userIndex: userIdx, endIndex: endIdx, segments } = row;
  const rendered: ReactNode[] = [];

  if (flat) {
    // Live tail: stays flat so streaming updates and tool progress stay in
    // view, and folds once the run ends.
    for (let renderIdx = userIdx; renderIdx < endIdx; renderIdx++) {
      rendered.push(renderMessage(renderIdx));
    }
    return rendered;
  }

  rendered.push(renderMessage(userIdx));
  // Duration and token totals (#392). One fold carries the turn whole; with several, each row shows its own part
  // and the turn's total follows them once.
  const stats = summarizeTurnFolds(messages, userIdx, endIdx, segments);
  const perFold = stats.folds.length > 1;
  // The replies between the folds read as one answer: the model is named again only where it changes, and only
  // the last reply keeps its action bar on show.
  const lastText = segments.findLastIndex((segment) => segment.kind === "text");
  let previousModel: AssistantMessage | undefined;
  let foldIdx = 0;
  // A message split across segments keeps its navigation ref on the first one.
  const attached = new Set<number>();
  segments.forEach((segment, segmentIdx) => {
    if (segment.kind === "text") {
      const msg = messages[segment.index] as AssistantMessage;
      const override = withAssistantBlocks(msg, segment.blocks, { omitUsage: !segment.last });
      if (!segment.last) override.errorMessage = undefined;
      const sameModel = previousModel !== undefined && previousModel.provider === msg.provider && previousModel.model === msg.model;
      previousModel = msg;
      rendered.push(renderMessage(segment.index, {
        attachRef: !attached.has(segment.index),
        keyPrefix: `text-${segmentIdx}`,
        messageOverride: override,
        ...(segment.last ? {} : { showTimestamp: false }),
        // Thinking can ride in a text segment; deferred text loads by source index.
        sourceBlockIndices: segment.blocks.map((block) => msg.content.indexOf(block)),
        hideModelLabel: sameModel,
        revealActions: segmentIdx !== lastText,
      }));
      attached.add(segment.index);
      return;
    }
    const refIdx = segment.pieces
      .filter((piece) => !attached.has(piece.index))
      .map((piece) => visibleRefIndexByMessage.get(piece.index))
      .find((value): value is number => typeof value === "number");
    for (const piece of segment.pieces) attached.add(piece.index);
    const foldStats = perFold ? stats.folds[foldIdx] : stats.whole;
    foldIdx += 1;
    rendered.push(
      <div
        key={`activity-${userIdx}-${segmentIdx}`}
        ref={refIdx === undefined ? undefined : (el) => { messageRefs.current[refIdx] = el; }}
      >
        <ProcessDetailsGroup messageCount={segment.stepCount} toolCallCount={segment.toolCallCount} turnStats={foldStats}>
          {() => renderActivityPieces(messages, segment.pieces, renderMessage)}
        </ProcessDetailsGroup>
      </div>,
    );
  });
  if (perFold) rendered.push(<WholeTurnStats key={`whole-${userIdx}`} stats={stats.whole} />);
  return rendered;
}
