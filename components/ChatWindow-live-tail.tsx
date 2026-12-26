"use client";

import { useEffect, useState, type ReactNode } from "react";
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

function RunStatusRow({ status }: { status: RunStatus }) {
  const { tn } = useI18n();
  const label = [status.label, ...status.extras].join(" · ");
  return (
    <div className="chat-status-row" data-status-row>
      <span aria-hidden className="live-status-dot live-pulse inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
      <span role="status" className="chat-status-label" title={label}>{label}</span>
      <span className="chat-status-meta" aria-live="off">
        {status.steps > 0 && tn("chatWindow.stepCount", status.steps)}
        {status.steps > 0 && status.startedAt !== null && " · "}
        {status.startedAt !== null && <ElapsedTime since={status.startedAt} />}
      </span>
    </div>
  );
}

/** What follows the running turn: its status line, then `!command` output, which is no part of the turn. */
export function ChatLiveTail({ status, held, deferredBash, pendingBash, sessionId }: ChatLiveTailProps) {
  return (
    <>
      {held}
      {status && <RunStatusRow status={status} />}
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
