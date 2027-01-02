import { resolveHostOrError } from "../api-utils";
import { lockedResponse, type LockView } from "../session-lock-view";
import type { Job, JobInput, JobRun } from "./types";

/** A job as the page lists it, beside its last and active run. */
export type JobView = Job & { lastRun: JobRun | null; activeRun: JobRun | null };

/** A pending wake-up as the page lists it. */
export interface JobWakeup {
  id: string;
  sessionId: string;
  sessionName: string | null;
  hostId: string;
  dueAt: number;
  createdAt: number;
  note: string;
}

/** A job is hidden while its folder, or the job's own session, is. */
export const jobHidden = (view: LockView | null, job: Job): boolean =>
  view !== null && (view.path(job.hostId, job.cwd) || (job.sameSessionId !== null && view.session(job.sameSessionId)));

/** A run is hidden while its session is; one without a session never is. */
export const runHidden = (view: LockView | null, run: JobRun): boolean => run.sessionId !== null && view !== null && view.session(run.sessionId);

export function jobView(view: LockView | null, job: Job, lastRun: JobRun | undefined, activeRun: JobRun | undefined): JobView {
  return { ...job, lastRun: lastRun && !runHidden(view, lastRun) ? lastRun : null, activeRun: activeRun && !runHidden(view, activeRun) ? activeRun : null };
}

/** The input with its folder checked on its computer: hidden to this owner (423), computer unknown (400 `invalid_job`
 * under `hostId`) or away (503), folder missing (400 under `cwd`). */
export async function checkedFolder(view: LockView | null, input: JobInput): Promise<{ input: JobInput } | { response: Response }> {
  if (view?.path(input.hostId, input.cwd)) return { response: lockedResponse() };
  const target = resolveHostOrError(input.hostId);
  if ("response" in target) return target.response.status === 404 ? { response: Response.json({ error: "Choose a host.", code: "invalid_job", field: "hostId" }, { status: 400 }) } : target;
  const checked = await target.host.sessionOps.validateCwd(input.cwd);
  if (!checked.ok) return { response: Response.json({ error: checked.error, code: "invalid_job", field: "cwd" }, { status: 400 }) };
  // The check again on the folder as the host names it: `~/…` and relative paths resolve elsewhere than they read.
  if (view?.path(input.hostId, checked.value.cwd)) return { response: lockedResponse() };
  return { input: { ...input, cwd: checked.value.cwd } };
}
