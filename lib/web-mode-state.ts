import type { RpcGoal } from "./pi-types";

/** A goal that is still open, with omp's own numbers: what the goal bar shows. */
export interface SessionGoal {
  id: string;
  objective: string;
  status: "active" | "paused" | "budget-limited";
  tokenBudget?: number;
  tokensUsed: number;
  timeUsedSeconds: number;
}

export interface ActivePlan {
  objective: string;
}

/** omp's goal record plus whether goal mode is on; null once completed or dropped. */
export function readSessionGoal(value: unknown, enabled: boolean): SessionGoal | null {
  if (!value || typeof value !== "object") return null;
  const goal = value as Partial<RpcGoal>;
  if (typeof goal.id !== "string" || typeof goal.objective !== "string" || !goal.objective) return null;
  if (goal.status !== "active" && goal.status !== "paused" && goal.status !== "budget-limited") return null;
  return {
    id: goal.id,
    objective: goal.objective,
    status: goal.status === "active" && !enabled ? "paused" : goal.status,
    ...(typeof goal.tokenBudget === "number" ? { tokenBudget: goal.tokenBudget } : {}),
    tokensUsed: Number(goal.tokensUsed) || 0,
    timeUsedSeconds: Number(goal.timeUsedSeconds) || 0,
  };
}

export function formatGoalElapsed(elapsedMs: number): string {
  const elapsedMinutes = Math.max(0, Math.floor(elapsedMs / 60_000));
  const hours = Math.floor(elapsedMinutes / 60);
  const minutes = elapsedMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}
