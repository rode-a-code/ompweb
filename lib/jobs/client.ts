"use client";

// The browser's side of /api/jobs, and what the sidebar knows about the page: whether a job failed since it was
// last looked at.
import { useEffect, useState, useSyncExternalStore } from "react";
import { openEventStream } from "../event-stream";
import { formatApiError, type ApiErrorPayload } from "../i18n/api-error";
import { useLock } from "../lock-store";
import { isRecord } from "../type-guards";
import type { Job, JobInput, JobRun } from "./types";

export type JobView = Job & { lastRun: JobRun | null; activeRun: JobRun | null };

export interface JobWakeup {
  id: string;
  sessionId: string;
  sessionName: string | null;
  hostId: string;
  dueAt: number;
  createdAt: number;
  note: string;
}

export interface JobsOverview {
  jobs: JobView[];
  wakeups: JobWakeup[];
  /** Agent tools are off, so no wake-up is sent. */
  wakeupsPaused: boolean;
  serverTimeZone: string;
  now: number;
}

export class JobApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly field?: string) {
    super(message);
  }
}

async function request<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    cache: "no-store",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const answer: unknown = await response.json().catch(() => null);
  if (!response.ok || !isRecord(answer)) {
    const payload = isRecord(answer) ? answer as ApiErrorPayload & { field?: string } : null;
    throw new JobApiError(formatApiError(payload), response.status, payload?.code, payload?.field);
  }
  return answer as T;
}

const jobUrl = (id: string) => `/api/jobs/${encodeURIComponent(id)}`;

export const listJobs = () => request<JobsOverview>("/api/jobs");
export const readJob = (id: string) => request<{ job: Job; runs: JobRun[] }>(jobUrl(id));
export const createJob = (input: JobInput) => request<{ job: Job }>("/api/jobs", "POST", input);
export const updateJob = (id: string, input: JobInput) => request<{ job: Job }>(jobUrl(id), "PATCH", input);
export const deleteJob = (id: string) => request<{ ok: true }>(jobUrl(id), "DELETE");
export const jobAction = (id: string, action: "run" | "stop" | "pause" | "resume") => request<{ job: Job }>(jobUrl(id), "POST", { action });

/** The server time up to which this browser has seen the jobs' outcomes on the page. */
const SEEN_KEY = "omp-web:scheduled-seen";
const seenListeners = new Set<() => void>();

function readSeen(): number {
  try {
    return Number(localStorage.getItem(SEEN_KEY)) || 0;
  } catch {
    return 0;
  }
}

export function markScheduledSeen(at: number): void {
  try {
    localStorage.setItem(SEEN_KEY, String(at));
  } catch {
    // Without storage the dot comes back with the next load.
    return;
  }
  for (const listener of seenListeners) listener();
}

function subscribeSeen(listener: () => void): () => void {
  seenListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    seenListeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

/** A job change reaches the browsers as a list refresh, and so do many other things. */
const DOT_REFRESH_MS = 3_000;

/** Whether some job's last run failed after the page was last looked at. */
export function useJobsFailedDot(): boolean {
  const { epoch } = useLock();
  const [failedAt, setFailedAt] = useState(0);
  const seen = useSyncExternalStore(subscribeSeen, readSeen, () => 0);
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const load = () => {
      timer = undefined;
      listJobs().then(({ jobs }) => {
        if (!cancelled) setFailedAt(Math.max(0, ...jobs.map(({ lastRun }) => (lastRun?.state === "failed" && !lastRun.stopped ? lastRun.endedAt ?? 0 : 0))));
      }).catch(() => {
        // The dot keeps what it knew; the page itself says when it cannot load.
      });
    };
    const schedule = () => {
      timer ??= window.setTimeout(load, DOT_REFRESH_MS);
    };
    load();
    const source = openEventStream({ kind: "running" });
    source.onmessage = (event) => {
      const frame = JSON.parse(event.data) as { refreshSessionList?: boolean };
      if (frame.refreshSessionList) schedule();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") schedule();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      source.close();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [epoch]);
  return failedAt > seen;
}
