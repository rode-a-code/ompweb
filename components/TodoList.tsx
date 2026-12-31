"use client";

import { Ban, CheckCircle2, Circle, CircleAlert, CircleDotDashed } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { TodoPhase } from "@/lib/pi-types";

/** Header height of the composer's work row (components/WorkPanel.tsx `WorkRow`): with the 1 px border above and below it is the row's 34 px. */
export const CARD_HEADER_HEIGHT = 32;

function TodoStatusIcon({ status }: { status: TodoPhase["tasks"][number]["status"] }) {
  const props = { size: 14, strokeWidth: 1.8, "aria-hidden": true as const };
  if (status === "completed") return <CheckCircle2 {...props} color="var(--accent)" />;
  if (status === "in_progress") return <CircleDotDashed {...props} color="var(--accent)" />;
  if (status === "blocked") return <CircleAlert {...props} color="var(--text-muted)" />;
  if (status === "abandoned") return <Ban {...props} color="var(--text-dim)" />;
  return <Circle {...props} color="var(--text-dim)" />;
}

/** The plan's task rows for the composer's work body (components/WorkPanel.tsx `WorkPanelBody`): one row per task in the order
 * given, with its status icon, completed and abandoned ones struck through and a blocker under the text. Phase names show only
 * when there is more than one phase. The caller decides which tasks it lists (the body folds the settled ones away). */
export function TodoRows({ phases }: { phases: TodoPhase[] }) {
  const { t } = useI18n();
  if (phases.every((phase) => phase.tasks.length === 0)) return null;
  const named = phases.length > 1;
  return (
    <div className="work-tasks">
      {phases.map((phase, phaseIndex) => (
        <div key={phase.id ?? `${phase.name}-${phaseIndex}`} className="work-task-phase">
          {named ? <div className="work-task-phase-name">{phase.name}</div> : null}
          {phase.tasks.map((task, taskIndex) => (
            <div
              key={task.id ?? `${task.content}-${taskIndex}`}
              className="work-task"
              aria-label={`${t(`chatWindow.todoStatus.${task.status}`)}: ${task.content}`}
            >
              <span className="work-task-icon"><TodoStatusIcon status={task.status} /></span>
              <span className="work-task-text">
                <span className={task.status === "completed" || task.status === "abandoned" ? "work-task-done" : undefined}>{task.content}</span>
                {task.blocker ? <span className="work-task-blocker">{t("chatWindow.todoBlocker", { blocker: task.blocker })}</span> : null}
              </span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
