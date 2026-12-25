export interface ActiveGoal {
  objective: string;
  startedAt: number;
  /** Session entry that set the goal; absent until that message is saved. */
  entryId?: string;
}

export interface ActivePlan {
  objective: string;
}

export function createActiveGoal(objective: string, startedAt = Date.now()): ActiveGoal {
  return { objective: objective.trim(), startedAt };
}

export function formatGoalElapsed(elapsedMs: number): string {
  const elapsedMinutes = Math.max(0, Math.floor(elapsedMs / 60_000));
  const hours = Math.floor(elapsedMinutes / 60);
  const minutes = elapsedMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}
