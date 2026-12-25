"use client";

import React, { useEffect, useId, useState } from "react";
import { Clock, ListChecks, Target, X } from "lucide-react";
import type { ActivePlan } from "@/lib/web-mode-state";
import { formatGoalElapsed } from "@/lib/web-mode-state";
import type { GoalControls, ShownGoal } from "@/lib/web-goal";
import { goalContinuationSettled, readGoalContinuation, writeGoalContinuation } from "@/lib/web-goal-settings";
import { formatCompactNumber } from "@/lib/format";
import { ConfirmDialog } from "@/components/ui/field";
import { ToggleSwitch } from "@/components/ui/ToggleSwitch";
import { toast } from "@/components/ui/toast";
import type { ScheduledPromptInfo } from "@/lib/pi-types";
import { useI18n } from "@/lib/i18n";

const RESET_CLOCK_SAME_DAY_MS = 20 * 3_600_000;

export function formatResetClock(atMs: number, now: number): string {
  const date = new Date(atMs);
  return atMs - now > RESET_CLOCK_SAME_DAY_MS
    ? date.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export type ScheduledPromptView = Pick<ScheduledPromptInfo, "dueAt" | "usageReset"> & { id?: number };

function ScheduledPromptButton({ onClick, color, children }: { onClick: () => void; color: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        flexShrink: 0,
        padding: "3px 9px",
        fontSize: 11,
        color,
        background: "transparent",
        border: `1px solid color-mix(in srgb, ${color} 45%, transparent)`,
        borderRadius: 6,
        cursor: "pointer",
        transition: "background var(--dur-fast) var(--ease-out-warm)",
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = `color-mix(in srgb, ${color} 12%, transparent)`; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
    >
      {children}
    </button>
  );
}

export function ScheduledPromptBanner({ prompt, onCancel, onSendNow }: {
  prompt?: ScheduledPromptView | null;
  onCancel?: (id: number) => void;
  onSendNow?: (id: number) => void;
}) {
  const { t } = useI18n();
  const [now] = useState(() => Date.now());
  if (!prompt) return null;
  const time = formatResetClock(prompt.dueAt, now);
  const usage = prompt.usageReset;
  const color = usage ? "var(--status-warning)" : "var(--accent)";
  const id = prompt.id;
  return (
    <div role="status" aria-live="polite" style={{
      marginBottom: 8, padding: "5px 10px",
      background: `color-mix(in srgb, ${color} 8%, transparent)`, border: `1px solid color-mix(in srgb, ${color} 25%, transparent)`,
      borderRadius: 6, fontSize: 12, color,
      display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6,
    }}>
      <Clock size={11} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0 }} />
      <span style={{ flex: "1 1 160px", minWidth: 0, overflowWrap: "anywhere" }}>
        {usage ? t("chatInput.scheduledPrompt.usageReset", { time }) : t("chatInput.scheduledPrompt.plain", { time })}
        {usage && usage.attempt > 1 && <span style={{ opacity: 0.7, marginLeft: 4 }}>{t("chatInput.scheduledPrompt.attempt", { attempt: usage.attempt, maxAttempts: usage.maxAttempts })}</span>}
      </span>
      {id !== undefined && (
        <span style={{ display: "flex", gap: 6, marginLeft: "auto" }}>
          {onSendNow && <ScheduledPromptButton onClick={() => onSendNow(id)} color={color}>{usage ? t("chatInput.scheduledPrompt.continueNow") : t("chatInput.scheduledPrompt.sendNow")}</ScheduledPromptButton>}
          {onCancel && <ScheduledPromptButton onClick={() => onCancel(id)} color={color}>{t("chatInput.scheduledPrompt.cancel")}</ScheduledPromptButton>}
        </span>
      )}
    </div>
  );
}

/** Compact action button for the queued follow-up bar. */
export function QueuedActionButton({
  onClick,
  title,
  accent = false,
  disabled = false,
  children,
}: {
  onClick: () => void;
  title: string;
  accent?: boolean;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      disabled={disabled}
      style={{
        flexShrink: 0,
        padding: "4px 8px", minHeight: 24,
        border: "none",
        borderRadius: 6,
        background: "transparent",
        color: accent ? "var(--accent)" : "var(--text-dim)",
        cursor: disabled ? "wait" : "pointer",
        opacity: disabled ? 0.5 : 1,
        fontSize: 11,
        fontWeight: accent ? 600 : 400,
        transition: "background var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm)",
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = "var(--bg-hover)";
        if (!accent) e.currentTarget.style.color = "var(--text-muted)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = "transparent";
        if (!accent) e.currentTarget.style.color = "var(--text-dim)";
      }}
    >
      {children}
    </button>
  );
}

export function ModelErrorBanner({ error }: { error?: string | null }) {
  const { t } = useI18n();
  if (!error) return null;
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        maxHeight: 120,
        marginBottom: 8,
        padding: "7px 10px",
        overflowY: "auto",
        border: "1px solid color-mix(in srgb, var(--status-error) 35%, transparent)",
        borderRadius: "var(--radius-control)",
        background: "color-mix(in srgb, var(--status-error) 8%, transparent)",
        color: "var(--status-error)",
        fontSize: 11,
        lineHeight: 1.45,
      }}
    >
      <svg
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ flexShrink: 0, marginTop: 1 }}
        aria-hidden="true"
      >
        <path d="M10.3 2.9 1.8 17a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 2.9a2 2 0 0 0-3.4 0Z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontWeight: 600 }}>{t("chatInput.modelError")}</div>
        <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{error}</div>
      </div>
    </div>
  );
}

/** Brings back a goal bar collapsed with its ×; styled like the composer chevron beside it. */
export function GoalIconButton({ onClick, style }: { onClick: () => void; style: React.CSSProperties }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="ui-focus-ring"
      aria-label={t("chatInput.showGoal")}
      title={t("chatInput.showGoal")}
      onClick={onClick}
      style={{ display: "flex", alignItems: "center", justifyContent: "center", padding: 0, borderRadius: "var(--radius-control)", border: "none", background: "transparent", color: "var(--accent)", cursor: "pointer", flexShrink: 0, ...style }}
    >
      <Target size={14} strokeWidth={2} aria-hidden="true" />
    </button>
  );
}

const GOAL_STATUS_KEYS: Record<ShownGoal["status"], string> = {
  active: "chatInput.goalActive",
  paused: "chatInput.goalPaused",
  "budget-limited": "chatInput.goalBudgetReached",
};

const goalActionStyle: React.CSSProperties = {
  minHeight: 40, padding: "6px 14px", borderRadius: "var(--radius-control)", border: "1px solid var(--border)",
  background: "var(--bg-panel)", color: "var(--text)", fontSize: 12, cursor: "pointer",
};

/** omp's `rpc` continuation setting, read while `shown` (null until then), and whether a change is still on its way to omp. */
function useGoalContinuation(shown: boolean): [boolean | null, boolean, (on: boolean) => void] {
  const [on, setOn] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!shown) return;
    let current = true;
    setOn(null);
    goalContinuationSettled().then(readGoalContinuation).then((value) => { if (current) setOn(value); }).catch(() => {});
    return () => { current = false; };
  }, [shown]);
  const change = (next: boolean) => {
    setOn(next);
    setSaving(true);
    writeGoalContinuation(next).catch((error: unknown) => {
      setOn(!next);
      toast.error(error instanceof Error ? error.message : String(error));
    });
    void goalContinuationSettled().then(() => setSaving(false));
  };
  return [on, saving, change];
}

function GoalBar({ controls, goal }: { controls: GoalControls; goal: ShownGoal }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [keepGoing, saving, setKeepGoing] = useGoalContinuation(expanded && controls.local);
  const busy = controls.busy || saving;
  const hintId = useId();
  return (
    <div
      style={{
        border: "1px solid color-mix(in srgb, var(--accent) 32%, var(--border))",
        borderRadius: "var(--radius-control)",
        background: "color-mix(in srgb, var(--accent) 7%, var(--bg-panel))",
      }}
    >
      <div style={{ display: "flex", alignItems: "stretch" }}>
        <button
          type="button"
          className="ui-focus-ring"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          title={expanded ? t("chatInput.collapseGoal") : t("chatInput.expandGoal")}
          style={{
            display: "flex", alignItems: "flex-start", gap: 8,
            flex: 1, minWidth: 0, minHeight: 44, padding: "6px 9px",
            border: "none", background: "none",
            color: "var(--text)", cursor: "pointer", textAlign: "left",
          }}
        >
          <Target size={14} strokeWidth={2} style={{ flexShrink: 0, marginTop: 1, color: "var(--accent)" }} aria-hidden="true" />
          <span style={{ display: "flex", flexDirection: "column", gap: 2, flex: 1, minWidth: 0 }}>
            <span style={{ color: "var(--text-dim)", fontSize: 10, fontFamily: "var(--font-mono)", textTransform: "uppercase", letterSpacing: "0.04em" }}>
              {t(GOAL_STATUS_KEYS[goal.status])} · {formatGoalElapsed(goal.timeUsedSeconds * 1000)} · {t("chatInput.goalTokens", { tokens: formatCompactNumber(goal.tokensUsed) })}
            </span>
            <span style={{ fontSize: 12, lineHeight: 1.4, overflow: expanded ? "auto" : "hidden", textOverflow: expanded ? undefined : "ellipsis", whiteSpace: expanded ? "pre-wrap" : "nowrap", overflowWrap: "anywhere", maxHeight: expanded ? "30dvh" : undefined }}>
              {goal.objective}
            </span>
          </span>
        </button>
        <button
          type="button"
          className="ui-focus-ring"
          onClick={() => controls.setCollapsed(true)}
          aria-label={t("chatInput.hideGoal")}
          title={t("chatInput.hideGoal")}
          style={{ display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, width: 44, border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer" }}
        >
          <X size={14} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>
      {expanded && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "0 9px 8px 31px" }}>
          {goal.lost && <p style={{ margin: 0, fontSize: 11, lineHeight: 1.4, color: "var(--text-muted)" }}>{t("chatInput.goalLost")}</p>}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {goal.status !== "budget-limited" && (
              <button type="button" className="ui-focus-ring" disabled={busy} onClick={() => controls.run(goal.status === "paused" ? "resume" : "pause")} style={goalActionStyle}>
                {t(goal.status === "paused" ? "chatInput.goalResume" : "chatInput.goalPause")}
              </button>
            )}
            <button type="button" className="ui-focus-ring" disabled={busy} onClick={() => controls.setConfirmingDrop(true)} style={goalActionStyle}>
              {t("chatInput.goalEnd")}
            </button>
          </div>
          {controls.local && (
            <div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontSize: 12 }}>{t("chatInput.goalKeepGoing")}</span>
                <ToggleSwitch checked={keepGoing === true} disabled={keepGoing === null || busy} onChange={setKeepGoing} aria-label={t("chatInput.goalKeepGoing")} aria-describedby={hintId} />
              </div>
              <p id={hintId} style={{ margin: 0, fontSize: 11, lineHeight: 1.4, color: "var(--text-dim)" }}>{t("chatInput.goalKeepGoingHint")}</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ComposerModeStatus({ goalControls, plan }: { goalControls?: GoalControls; plan?: ActivePlan | null }) {
  const { t } = useI18n();
  const goal = goalControls?.goal;
  if (!goal && !plan) return null;
  return (
    <>
      {goalControls && goal && (
        <ConfirmDialog
          open={goalControls.confirmingDrop}
          onOpenChange={goalControls.setConfirmingDrop}
          title={t("chatInput.goalEndTitle")}
          description={goal.objective}
          confirmLabel={t("chatInput.goalEnd")}
          cancelLabel={t("chatInput.cancel")}
          danger
          busy={goalControls.busy}
          onConfirm={() => {
            goalControls.setConfirmingDrop(false);
            goalControls.run("drop");
          }}
        />
      )}
      {(plan || (goal && !goalControls.collapsed)) && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 8 }}>
          {goalControls && goal && !goalControls.collapsed && <GoalBar key={goal.id} controls={goalControls} goal={goal} />}
          {plan && (
            <div role="status" aria-live="polite" style={{ display: "flex", alignItems: "center", gap: 7, padding: "5px 9px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text-muted)", fontSize: 12 }}>
              <ListChecks size={14} strokeWidth={2} style={{ flexShrink: 0, color: "var(--accent)" }} aria-hidden="true" />
              <span style={{ fontWeight: 600 }}>{t("chatInput.planningInProgress")}</span>
              <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)" }}>{plan.objective}</span>
            </div>
          )}
        </div>
      )}
    </>
  );
}
