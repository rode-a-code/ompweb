export type JobSchedule =
  | { kind: "days"; days: number[]; time: string }
  | { kind: "every"; minutes: number }
  | { kind: "once"; at: number };

export interface JobInput {
  name: string;
  prompt: string;
  schedule: JobSchedule;
  timeZone: string;
  where: "new" | "same";
  hostId: string;
  cwd: string;
  model?: { provider: string; modelId: string };
  thinkingLevel?: string;
  tells: "always" | "changed" | "failed" | "never";
  catchUp: boolean;
  maxMinutes: number | null;
  maxCost: number | null;
}

export interface Job extends JobInput {
  id: string;
  createdAt: number;
  updatedAt: number;
  paused: boolean;
  anchorAt: number;
  nextAt: number | null;
  sameSessionId: string | null;
}

export type JobRunState = "starting" | "running" | "worked" | "failed" | "skipped";

export interface JobRun {
  id: string;
  jobId: string;
  slotAt: number;
  startedAt: number;
  endedAt: number | null;
  state: JobRunState;
  late: boolean;
  manual: boolean;
  begun: boolean;
  waiting: boolean;
  unchanged: boolean;
  /** Failed because the user stopped it: shown as stopped, not as a failure. */
  stopped: boolean;
  result: string | null;
  sessionId: string | null;
  hostId: string;
  cost: number | null;
}

export const MAX_JOBS = 100;
export const MAX_JOB_NAME = 80;
export const MAX_JOB_PROMPT = 20_000;

export const MIN_EVERY_MINUTES = 5;
export const MAX_EVERY_MINUTES = 10_080;

export const MIN_JOB_MINUTES = 1;
export const MAX_JOB_MINUTES = 1_440;
export const DEFAULT_MAX_MINUTES = 30;

export const MIN_JOB_COST = 0.01;
export const MAX_JOB_COST = 1_000;
export const DEFAULT_MAX_COST = 2;
