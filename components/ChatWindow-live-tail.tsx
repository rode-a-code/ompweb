"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import type { BashExecutionMessage } from "@/lib/types";
import { useI18n } from "@/lib/i18n";
import { formatTurnDuration } from "@/lib/turn-stats";
import { MessageView } from "./MessageView";

/** The run that is on, as its one status line shows it. */
export interface RunStatus {
  /** What the agent does now. */
  label: string;
  /** Tool calls of the run so far. */
  steps: number;
  /** When the run began; null while unknown. */
  startedAt: number | null;
  /** Subagents at work and the current todo phase. */
  extras: string[];
}

export interface ChatLiveTailProps {
  status: RunStatus | null;
  /** The steps and time are a button that closes and opens the run's turns while they have steps to fold; null leaves plain text. */
  fold?: { expanded: boolean; onToggle: () => void } | null;
  /** A prompt omp has not echoed yet: its turn does not exist, so it precedes the status line. */
  held?: ReactNode;
  /** `!command` results omp holds back until a later prompt records them. */
  deferredBash: BashExecutionMessage[];
  /** A `!command` the user started that has no result yet. */
  pendingBash: { command: string; excludeFromContext: boolean } | null;
  sessionId: string | undefined;
}

/** Ticks in its own leaf, so a second passing renders nothing else. */
function ElapsedTime({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  // The start is omp's clock: a browser running behind it starts at zero.
  return <>{formatTurnDuration(Math.max(1000, now - since))}</>;
}

function RunStatusRow({ status, fold }: { status: RunStatus; fold?: { expanded: boolean; onToggle: () => void } | null }) {
  const { t, tn } = useI18n();
  const label = [status.label, ...status.extras].join(" · ");
  const meta = (
    <>
      {status.steps > 0 && tn("chatWindow.stepCount", status.steps)}
      {status.steps > 0 && status.startedAt !== null && " · "}
      {status.startedAt !== null && <ElapsedTime since={status.startedAt} />}
    </>
  );
  return (
    <div className="chat-status-row" data-status-row>
      <span aria-hidden className="live-status-dot live-pulse inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
      <span role="status" className="chat-status-label" title={label}>{label}</span>
      {fold ? (
        // The ticking time is the button's own text and no live region: a second passing is not announced.
        <button
          type="button"
          className="chat-status-toggle"
          aria-expanded={fold.expanded}
          aria-live="off"
          title={fold.expanded ? t("chatWindow.collapseProcessDetails") : t("chatWindow.expandProcessDetails")}
          onClick={fold.onToggle}
        >
          <ChevronDown
            size={12}
            strokeWidth={1.8}
            aria-hidden="true"
            style={{ flexShrink: 0, transform: fold.expanded ? "rotate(180deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }}
          />
          {meta}
        </button>
      ) : (
        <span className="chat-status-meta" aria-live="off">{meta}</span>
      )}
    </div>
  );
}

/** What follows the running turn: its status line, then `!command` output, which is no part of the turn. */
export function ChatLiveTail({ status, fold = null, held, deferredBash, pendingBash, sessionId }: ChatLiveTailProps) {
  return (
    <>
      {held}
      {status && <RunStatusRow status={status} fold={fold} />}
      {deferredBash.map((message, index) => (
        <MessageView
          key={index}
          message={message}
          sessionId={sessionId}
        />
      ))}

      {pendingBash && (
        <MessageView
          message={{
            role: "bashExecution",
            command: pendingBash.command,
            output: "",
            excludeFromContext: pendingBash.excludeFromContext,
          } as BashExecutionMessage}
          sessionId={sessionId}
        />
      )}
    </>
  );
}
