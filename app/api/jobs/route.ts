import { requestJson } from "@/lib/api-utils";
import { LOCAL_HOST_ID } from "@/lib/hosts/registry";
import { listSessionsAllHosts } from "@/lib/hosts/session-index";
import { parseJobInput } from "@/lib/jobs/input";
import { checkedFolder, jobHidden, jobView, type JobWakeup } from "@/lib/jobs/server-view";
import { activeRun, createJob, lastRun, listJobs } from "@/lib/jobs/store";
import { MAX_JOBS } from "@/lib/jobs/types";
import { lockViewFor, type LockView } from "@/lib/session-lock-view";
import type { SessionInfo } from "@/lib/types";
import { listPendingWakeups } from "@/lib/wakeups/store";
import { readAgentToolsEnabledFromDisk } from "@/lib/web-settings";
import { requestOwner } from "@/lib/web-auth";

/** A prompt may be 20 000 characters, each a six-byte escape in JSON. */
const MAX_BODY_BYTES = 256 * 1024;

const invalid = (field: string, error: string): Response => Response.json({ error, code: "invalid_job", field }, { status: 400 });

/** The pending wake-ups with their session's name and computer; those of hidden sessions stay out, and an unreadable store lists none. */
async function wakeupsView(view: LockView | null): Promise<{ total: number; visible: JobWakeup[] }> {
  let pending: ReturnType<typeof listPendingWakeups>;
  try {
    pending = listPendingWakeups();
  } catch (error) {
    console.warn(`[omp-web] jobs: the wake-ups could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return { total: 0, visible: [] };
  }
  // Without a wake-up the session lists are not read at all: most owners have none.
  if (pending.length === 0) return { total: 0, visible: [] };
  let sessions: SessionInfo[] = [];
  try {
    sessions = await listSessionsAllHosts();
  } catch (error) {
    console.warn(`[omp-web] jobs: the sessions could not be listed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const byId = new Map(sessions.map((session) => [session.id, session]));
  try {
    const visible: JobWakeup[] = [];
    for (const wakeup of pending) {
      const session = byId.get(wakeup.sessionId);
      // Fail closed: a session the lists do not know may still be protected through its workspace.
      if (view && (!session || view.session(wakeup.sessionId) || view.path(session.hostId, session.cwd))) continue;
      visible.push({ id: wakeup.id, sessionId: wakeup.sessionId, sessionName: session?.name ?? null, hostId: session?.hostId ?? LOCAL_HOST_ID, dueAt: wakeup.dueAt, createdAt: wakeup.createdAt, note: wakeup.note });
    }
    return { total: pending.length, visible };
  } catch (error) {
    console.warn(`[omp-web] jobs: the wake-ups could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return { total: 0, visible: [] };
  }
}

/** GET /api/jobs — every job with its last and active run, every pending wake-up, and the server's clock (docs/specs/2027-01-02-scheduled-jobs-design.md). */
export async function GET(req: Request) {
  const view = lockViewFor(requestOwner(req));
  const jobs = listJobs()
    .filter((job) => !jobHidden(view, job))
    .map((job) => jobView(view, job, lastRun(job.id), activeRun(job.id)));
  const wakeups = await wakeupsView(view);
  return Response.json({
    jobs,
    wakeups: wakeups.visible,
    wakeupsPaused: wakeups.total > 0 && !readAgentToolsEnabledFromDisk(),
    serverTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    now: Date.now(),
  }, { headers: { "Cache-Control": "no-store" } });
}

/** POST /api/jobs — a new job from the whole `JobInput`; 400 `invalid_job` names the field, 409 `job_limit` at the limit. */
export async function POST(req: Request) {
  const parsed = await requestJson(req, MAX_BODY_BYTES);
  if ("response" in parsed) return parsed.response;
  const now = Date.now();
  const result = parseJobInput(parsed.body, now);
  if (!result.ok) return invalid(result.field, result.error);
  const checked = await checkedFolder(lockViewFor(requestOwner(req)), result.input);
  if ("response" in checked) return checked.response;
  const created = createJob(checked.input, now);
  if (created.kind === "limit") return Response.json({ error: `At most ${MAX_JOBS} jobs.`, code: "job_limit" }, { status: 409 });
  return Response.json({ job: created.job });
}
