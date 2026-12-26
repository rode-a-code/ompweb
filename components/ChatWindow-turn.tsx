"use client";

import { memo, type ReactNode, type RefObject } from "react";
import { ChevronDown, Layers } from "lucide-react";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, ToolResultMessage } from "@/lib/types";
import { useI18n } from "@/lib/i18n";
import { isPrelude, planTurnFold, planTurnSegments, turnMessageKeys, type ActivityPiece, type TranscriptSegment, type Turn } from "@/lib/chat-transcript-plan";
import type { ForkTarget } from "@/lib/chat-fork";
import { isReplyBlock } from "@/lib/message-display";
import { formatCost, formatTokens } from "@/lib/subagent-format";
import { formatTurnDuration, summarizeTurnFolds, type TurnStats } from "@/lib/turn-stats";
import { haveSameRelevantToolResults, MessageView } from "./MessageView";

/** What every turn renders with; a new object re-renders all of them. */
export interface TurnContext {
  modelNames: Record<string, string>;
  cwd: string | undefined;
  onOpenFile?: (filePath: string) => void;
  sessionId: string | undefined;
  toolCallsDefaultCollapsed: boolean;
  expandThinkingByDefault: boolean;
  hideThinking: boolean;
  showToolCalls: boolean;
  /** Fold a running turn's activity into rows; off renders an open running turn flat. */
  hideToolActivity: boolean;
  neverFold: boolean;
  isNew: boolean;
  sessionBusy: boolean;
  isCompacting: boolean;
  forkingEntryId: string | null;
  editingEntryId: string | null;
  handleFork: (entryId: string, editPrompt: boolean, clone?: boolean) => void;
  handleEdit: (entryId: string, content: string) => Promise<boolean>;
  /** Saved user and assistant messages: their index in the transcript and in the navigation refs. */
  refByMessage: Map<AgentMessage, { index: number; ref: number }>;
  /** Where a saved message can be forked (lib/chat-fork.ts). */
  forkByMessage: Map<AgentMessage, ForkTarget>;
  messageRefs: RefObject<(HTMLDivElement | null)[]>;
  onToggleTurn: (turnKey: string, open: boolean) => void;
  onToggleActivity: (activityKey: string) => void;
}

export interface TurnViewProps {
  ctx: TurnContext;
  /** The whole transcript, unsaved and streaming messages included. */
  messages: AgentMessage[];
  entryIds: string[];
  toolResults: Map<string, ToolResultMessage>;
  turn: Turn;
  /** The messages this row renders: the whole turn, or one of them. */
  start: number;
  end: number;
  turnKey: string;
  /** Part of the run that is on: no header and no action bars; closed, it shows what a closed finished turn does. */
  live: boolean;
  /** The turn's process is open: a finished turn behind its header, a running turn's steps and comments. */
  open: boolean;
  /** The reader opened the header themselves. */
  opened: boolean;
  /** Keys of the open activity rows of this turn, newline separated. */
  openActivity: string;
  /** The message omp is writing, when it is in this turn. */
  streaming: AgentMessage | null;
  tokensPerSecond: number | null | undefined;
}

/** A key per message of a turn that saving it does not change (by index in the transcript). */
function entryKeys(messages: readonly AgentMessage[], turn: Turn): (index: number) => string {
  const keys = turnMessageKeys(messages, turn.start, turn.end);
  return (index) => (turn.anchored && index === turn.start ? "anchor" : keys[index - turn.start]);
}

/** A key per segment that stays the same as the turn grows and when it folds: a message's first text is that message. */
export function segmentKeys(messages: readonly AgentMessage[], turn: Turn, segments: TranscriptSegment[]): string[] {
  const keyOf = entryKeys(messages, turn);
  const seen = new Map<string, number>();
  return segments.map((segment) => {
    const key = keyOf(segment.kind === "activity" ? segment.pieces[0].index : segment.index);
    const base = segment.kind === "activity" ? `${key}:a` : segment.kind === "image" ? `${key}:i` : `${key}:t`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 && (segment.kind === "text" || segment.kind === "bash") ? key : `${base}${n}`;
  });
}

// A part of a split message keeps its object from render to render, so MessageView's memo holds while its turn streams.
const subsets = new WeakMap<AssistantMessage, Map<string, AssistantMessage>>();

function assistantSubset(message: AssistantMessage, blocks: AssistantContentBlock[], whole: boolean): AssistantMessage {
  if (whole && blocks.length === message.content.length) return message;
  let parts = subsets.get(message);
  if (!parts) subsets.set(message, parts = new Map());
  const range = `${whole}:${blocks.map((block) => message.content.indexOf(block))}`;
  const known = parts.get(range);
  if (known) return known;
  const subset = { ...message, content: blocks };
  if (!whole) {
    subset.usage = undefined;
    subset.errorMessage = undefined;
  }
  parts.set(range, subset);
  return subset;
}

/** A one-line disclosure row: a turn's header, or a run of activity. */
function DisclosureRow({ expanded, onToggle, label, turnHeader }: { expanded: boolean; onToggle: () => void; label: string; turnHeader?: boolean }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className="process-details-toggle"
      title={expanded ? t("chatWindow.collapseProcessDetails") : t("chatWindow.expandProcessDetails")}
      {...(turnHeader ? { "data-turn-header": true } : { "data-activity-row": true })}
    >
      <Layers size={12} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0, color: "var(--accent)" }} />
      <ChevronDown
        size={12}
        strokeWidth={1.8}
        aria-hidden="true"
        style={{ flexShrink: 0, transform: expanded ? "rotate(180deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }}
      />
      <span className="process-details-label">{label}</span>
    </button>
  );
}

function TurnHeader({ open, onToggle, steps, comments, stats }: { open: boolean; onToggle: () => void; steps: number; comments: number; stats: TurnStats }) {
  const { t, tn } = useI18n();
  const parts: string[] = [];
  if (steps > 0) parts.push(tn("chatWindow.stepCount", steps));
  if (comments > 0) parts.push(tn("chatWindow.commentCount", comments));
  const duration = formatTurnDuration(stats.durationMs);
  if (duration) parts.push(duration);
  // A missing usage record never reads as zero.
  if (stats.inputTokens !== null) {
    parts.push(t("chatWindow.turnTokens", { input: formatTokens(stats.inputTokens) ?? "0", output: formatTokens(stats.outputTokens ?? 0) ?? "0" }));
  }
  const cost = formatCost(stats.cost ?? undefined);
  if (cost) parts.push(cost);
  return (
    <div style={{ marginBottom: 6 }}>
      <DisclosureRow turnHeader expanded={open} onToggle={onToggle} label={parts.join(" · ")} />
    </div>
  );
}

function renderTurn(props: TurnViewProps, tn: (key: string, count: number) => string): ReactNode[] {
  const { ctx, messages, entryIds, toolResults, turn, start, end, turnKey, live, open, opened, openActivity, streaming, tokensPerSecond } = props;
  const keyOf = entryKeys(messages, turn);
  const prelude = isPrelude(turn);
  const segments = prelude ? [] : planTurnSegments(messages, turn, { hideThinking: ctx.hideThinking, showThinking: ctx.expandThinkingByDefault, showToolCalls: ctx.showToolCalls });
  const fold = planTurnFold(messages, segments);
  // The one reply whose action bar stays on show; every earlier one waits for hover, focus or a tap.
  const finalReply = fold.closed.findLast((segment) => segment?.kind === "text");
  const finalIndex = finalReply?.kind === "text" ? finalReply.index : -1;
  let lastAssistant = -1;
  for (let index = turn.end - 1; index >= turn.start && lastAssistant < 0; index -= 1) {
    if (messages[index].role === "assistant") lastAssistant = index;
  }
  // The model is named once per turn, and again where it changes.
  let previousModel: AssistantMessage | undefined;
  const attached = new Set<number>();

  const refFor = (indices: number[]) => {
    const refs: number[] = [];
    for (const index of indices) {
      const saved = ctx.refByMessage.get(messages[index]);
      if (!saved || attached.has(index)) continue;
      attached.add(index);
      refs.push(saved.ref);
    }
    return refs.length === 0 ? undefined : (element: HTMLDivElement | null) => {
      for (const ref of refs) ctx.messageRefs.current[ref] = element;
    };
  };

  // `piece`: blocks inside an activity row, which never name the model. `noTime`: more of the message follows.
  const view = (index: number, options: { override?: AssistantMessage; piece?: boolean; noTime?: boolean } = {}) => {
    const original = messages[index];
    const message = options.override ?? original;
    const writing = original === streaming;
    const assistant = message.role === "assistant" ? message : null;
    const fork = ctx.forkByMessage.get(original);
    // Assistant rows fork from reply text or a visible error, not from each thinking or tool step.
    const forkable = !assistant || !!assistant.errorMessage?.trim() || (Array.isArray(assistant.content) && assistant.content.some(isReplyBlock));
    const canFork = !ctx.sessionBusy && !ctx.isNew && !!fork && forkable;
    const entryId = entryIds[index] || undefined;
    const canEdit = !ctx.sessionBusy && !ctx.isCompacting && !ctx.isNew && message.role === "user" && !message.branchSummary && !!entryId;
    const pending = ctx.forkingEntryId !== null || ctx.editingEntryId !== null;
    let hideModelLabel = !!options.piece;
    if (assistant && !options.piece) {
      hideModelLabel = previousModel?.provider === assistant.provider && previousModel?.model === assistant.model;
      previousModel = assistant;
    }
    return (
      <MessageView
        message={message}
        isStreaming={writing || undefined}
        liveTokensPerSecond={writing ? tokensPerSecond : undefined}
        toolResults={toolResults}
        modelNames={ctx.modelNames}
        cwd={ctx.cwd}
        onOpenFile={ctx.onOpenFile}
        entryId={entryId}
        forkEntryId={fork?.entryId}
        forkEditsPrompt={fork?.editPrompt}
        forkClonesSession={fork?.clone}
        onFork={canFork ? ctx.handleFork : undefined}
        forking={ctx.forkingEntryId === fork?.entryId}
        forkDisabled={pending}
        onEdit={canEdit ? ctx.handleEdit : undefined}
        editing={ctx.editingEntryId === entryId}
        editDisabled={pending}
        showTimestamp={!options.piece && !options.noTime && !writing && index === lastAssistant}
        prevTimestamp={index > 0 ? messages[index - 1].timestamp : undefined}
        hideModelLabel={hideModelLabel}
        noActions={live}
        revealActions={!prelude && index !== finalIndex}
        sessionId={ctx.sessionId}
        toolCallsDefaultCollapsed={ctx.toolCallsDefaultCollapsed}
        expandThinkingByDefault={ctx.expandThinkingByDefault}
        hideThinking={ctx.hideThinking}
        sourceBlockIndices={options.override && assistant ? assistant.content.map((block) => (original as AssistantMessage).content.indexOf(block)) : undefined}
      />
    );
  };

  // Every entry sits in the same wrapper however the turn renders, so saving and folding never remount one.
  const entry = (index: number, key: string, content: ReactNode) => (
    <div key={key} data-message-index={ctx.refByMessage.get(messages[index])?.index} ref={refFor([index])}>{content}</div>
  );

  const rendered: ReactNode[] = [];
  // Flat: a running turn whose activity the setting shows as full cards, unless the reader or the preference closed it.
  if (ctx.neverFold || prelude || (live && !ctx.hideToolActivity && open)) {
    for (let index = start; index < end; index += 1) {
      if (messages[index].role !== "toolResult") rendered.push(entry(index, keyOf(index), view(index)));
    }
    return rendered;
  }

  if (turn.anchored) rendered.push(entry(turn.start, "anchor", view(turn.start)));
  const header = !live && fold.foldable;
  // A closed running turn shows what a closed finished one does, without the header: the status row after it stands for it.
  const shown = !open && (header || live) ? fold.closed : segments;
  const activityCount = segments.filter((segment) => segment.kind === "activity").length;
  // One run of steps and no hidden comment: opening the header shows the steps themselves.
  const direct = header && open && opened && fold.comments === 0 && activityCount === 1;
  const stats = summarizeTurnFolds(messages, turn.start, turn.end, segments);
  const segmentKey = segmentKeys(messages, turn, segments);
  const openKeys = new Set(openActivity.split("\n"));
  let activityIndex = 0;

  const activityPieces = (pieces: ActivityPiece[], key: string) => pieces.map((piece, n) => {
    const message = messages[piece.index] as AssistantMessage;
    return (
      <div key={`${key}:p${n}`}>
        {view(piece.index, piece.blocks ? { override: assistantSubset(message, piece.blocks, false), piece: true } : { piece: true })}
      </div>
    );
  });

  const body: ReactNode[] = [];
  segments.forEach((segment, i) => {
    const key = segmentKey[i];
    const duration = segment.kind === "activity" ? formatTurnDuration(stats.folds[activityIndex++]) : null;
    const visible = shown[i];
    if (!visible) return;
    if (visible.kind === "activity") {
      if (direct) {
        body.push(<div key={key} ref={refFor(visible.pieces.map((piece) => piece.index))}>{activityPieces(visible.pieces, key)}</div>);
        return;
      }
      const rowKey = `${turnKey}/${key}`;
      const expanded = openKeys.has(rowKey);
      const label = [tn("chatWindow.stepCount", visible.stepCount), duration].filter(Boolean).join(" · ");
      body.push(
        <div key={key} ref={refFor(visible.pieces.map((piece) => piece.index))} style={{ marginBottom: 4 }}>
          <DisclosureRow expanded={expanded} onToggle={() => ctx.onToggleActivity(rowKey)} label={label} />
          {expanded && <div style={{ marginTop: 3 }}>{activityPieces(visible.pieces, key)}</div>}
        </div>,
      );
      return;
    }
    if (visible.kind === "bash") {
      body.push(entry(visible.index, key, view(visible.index)));
      return;
    }
    const message = messages[visible.index] as AssistantMessage;
    const ends = visible.kind === "text" && visible.last;
    const override = assistantSubset(message, visible.blocks, ends);
    body.push(entry(visible.index, key, view(visible.index, { override: override === message ? undefined : override, noTime: !ends })));
  });

  if (header) {
    // Jumps to a message the closed turn hides land on the header.
    const hidden: number[] = [];
    for (let index = turn.start; index < turn.end; index += 1) hidden.push(index);
    rendered.push(
      <div key="header" ref={refFor(hidden)}>
        <TurnHeader open={open} onToggle={() => ctx.onToggleTurn(turnKey, !open)} steps={fold.steps} comments={fold.comments} stats={stats.whole} />
      </div>,
    );
  }
  rendered.push(...body);
  return rendered;
}

/** The streaming message of another turn does not concern this one. */
function sameTurnProps(prev: TurnViewProps, next: TurnViewProps): boolean {
  if (prev.ctx !== next.ctx || prev.turnKey !== next.turnKey || prev.live !== next.live || prev.open !== next.open
    || prev.opened !== next.opened || prev.openActivity !== next.openActivity || prev.start !== next.start || prev.end !== next.end
    || prev.turn.start !== next.turn.start || prev.turn.end !== next.turn.end || prev.turn.anchored !== next.turn.anchored
    || prev.streaming !== next.streaming || (next.streaming !== null && prev.tokensPerSecond !== next.tokensPerSecond)) return false;
  // The message before the turn gives its first reply's thinking time.
  for (let index = Math.max(0, next.turn.start - 1); index < next.turn.end; index += 1) {
    const message = next.messages[index];
    if (prev.messages[index] !== message || prev.entryIds[index] !== next.entryIds[index]
      || !haveSameRelevantToolResults(message, prev.toolResults, next.toolResults)) return false;
  }
  return true;
}

/** One row of the transcript. Memoized: a token streaming into the last turn leaves the finished ones alone. */
export const TurnView = memo(function TurnView(props: TurnViewProps) {
  const { tn } = useI18n();
  return <>{renderTurn(props, tn)}</>;
}, sameTurnProps);
