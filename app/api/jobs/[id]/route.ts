import { requestJson } from "@/lib/api-utils";
import { parseJobInput } from "@/lib/jobs/input";
import { checkedFolder, jobHidden, runHidden } from "@/lib/jobs/server-view";
import { admitManualRun, deleteJob, getJob, listRuns, requestStop, setJobPaused, updateJob } from "@/lib/jobs/store";
import { lockViewFor, lockedResponse } from "@/lib/session-lock-view";
import { isRecord } from "@/lib/type-guards";
import { requestOwner } from "@/lib/web-auth";

/** A prompt may be 20 000 characters, each a six-byte escape in JSON. */
const MAX_BODY_BYTES = 256 * 1024;

const notFound = (): Response => Response.json({ error: "That job no longer exists.", code: "job_not_found" }, { status: 404 });
const running = (): Response => Response.json({ error: "The job is running.", code: "job_running" }, { status: 409 });

type Context = { params: Promise<{ id: string }> };

/** The job the path names, or the answer in its place: 404, or 423 while it is hidden for this owner. */
async function visibleJob(req: Request, params: Context["params"]): Promise<{ id: string; job: NonNullable<ReturnType<typeof getJob>> } | { response: Response }> {
  const { id } = await params;
  const job = getJob(id);
  if (!job) return { response: notFound() };
  if (jobHidden(lockViewFor(requestOwner(req)), job)) return { response: lockedResponse() };
  return { id, job };
}

/** GET /api/jobs/[id] — the job and its runs, newest first; runs of hidden sessions stay out. */
export async function GET(req: Request, { params }: Context) {
  const found = await visibleJob(req, params);
  if ("response" in found) return found.response;
  const view = lockViewFor(requestOwner(req));
  return Response.json({ job: found.job, runs: listRuns(found.id).filter((run) => !runHidden(view, run)) }, { headers: { "Cache-Control": "no-store" } });
}

/** PATCH /api/jobs/[id] — the whole `JobInput`; a folder hidden for this owner is 423, as for creating. */
export async function PATCH(req: Request, { params }: Context) {
  const found = await visibleJob(req, params);
  if ("response" in found) return found.response;
  const parsed = await requestJson(req, MAX_BODY_BYTES);
  if ("response" in parsed) return parsed.response;
  const now = Date.now();
  // A finished "once" schedule is kept as it is, so such a job can still be renamed.
  const result = parseJobInput(parsed.body, now, found.job.schedule);
  if (!result.ok) return Response.json({ error: result.error, code: "invalid_job", field: result.field }, { status: 400 });
  const checked = await checkedFolder(lockViewFor(requestOwner(req)), result.input);
  if ("response" in checked) return checked.response;
  const updated = updateJob(found.id, checked.input, now);
  return updated ? Response.json({ job: updated }) : notFound();
}

/** DELETE /api/jobs/[id] — refused with 409 `job_running` while a run is active; the sessions stay. */
export async function DELETE(req: Request, { params }: Context) {
  const found = await visibleJob(req, params);
  if ("response" in found) return found.response;
  const outcome = deleteJob(found.id);
  if (outcome === "running") return running();
  return outcome === "not_found" ? notFound() : Response.json({ ok: true });
}

/** POST /api/jobs/[id]  body: { action: "run" | "stop" | "pause" | "resume" } → { job }. "run" is 409 `job_running` while one is
 * active; "stop" 409 `job_not_running` without one. */
export async function POST(req: Request, { params }: Context) {
  const found = await visibleJob(req, params);
  if ("response" in found) return found.response;
  const parsed = await requestJson(req, MAX_BODY_BYTES);
  if ("response" in parsed) return parsed.response;
  const action = isRecord(parsed.body) ? parsed.body.action : undefined;
  const now = Date.now();
  if (action === "run") {
    const outcome = admitManualRun(found.id, now);
    if (outcome.kind === "running") return running();
    if (outcome.kind === "not_found") return notFound();
  } else if (action === "stop") {
    const outcome = requestStop(found.id, now);
    if (outcome === "not_running") return Response.json({ error: "The job is not running.", code: "job_not_running" }, { status: 409 });
    if (outcome === "not_found") return notFound();
  } else if (action === "pause" || action === "resume") {
    if (!setJobPaused(found.id, action === "pause", now)) return notFound();
  } else {
    return Response.json({ error: "The action must be run, stop, pause or resume.", code: "invalid_job_action" }, { status: 400 });
  }
  const job = getJob(found.id);
  return job ? Response.json({ job }) : notFound();
}
