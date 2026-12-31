// What the one row above the composer and the body it opens say about a session's tasks and subagents. Pure: the
// components (components/WorkPanel.tsx) and their tests share it.

import type { TodoItem, TodoPhase } from "./pi-types";
import { isRunningSubagent, type SubagentInfo } from "./subagent-types";

export interface WorkSummary {
  /** Every task of every phase, in order. */
  tasks: TodoItem[];
  /** Completed tasks. */
  done: number;
  /** Completed and abandoned tasks: the ones nobody works on again. */
  settled: number;
  total: number;
  /** The first task in progress, or null. */
  current: TodoItem | null;
  /** Where the plan is: one past the settled tasks, never past the end (0 without tasks). */
  position: number;
  /** Entries still working; a `saved` one included, as the server has not said otherwise. */
  running: SubagentInfo[];
  /** Every entry that is not running, whatever its status says. */
  finished: SubagentInfo[];
  /** The finished entries that failed. */
  failed: SubagentInfo[];
  /** Something is under way: a subagent, or the run on a task. */
  working: boolean;
}

export function workSummary(todoPhases: TodoPhase[], subagents: SubagentInfo[], runActive: boolean): WorkSummary {
  const tasks = todoPhases.flatMap((phase) => phase.tasks);
  const current = tasks.find((task) => task.status === "in_progress") ?? null;
  const settled = tasks.filter((task) => task.status === "completed" || task.status === "abandoned").length;
  const running = subagents.filter(isRunningSubagent);
  const finished = subagents.filter((subagent) => !isRunningSubagent(subagent));
  return {
    tasks,
    done: tasks.filter((task) => task.status === "completed").length,
    settled,
    total: tasks.length,
    current,
    position: Math.min(settled + 1, tasks.length),
    running,
    finished,
    failed: finished.filter((subagent) => subagent.status === "failed"),
    working: running.length > 0 || (runActive && current !== null),
  };
}

/** Whether there is anything for the row, the sheet and the Activity tab to show: a task (a phase without tasks does not count) or a subagent. */
export function hasWork(todoPhases: TodoPhase[], subagents: SubagentInfo[]): boolean {
  return subagents.length > 0 || todoPhases.some((phase) => phase.tasks.length > 0);
}
