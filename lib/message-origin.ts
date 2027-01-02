export const ORIGIN_MAX_BYTES = 4096;

export interface SessionOriginRef {
  id: string;
  name: string | null;
  hostId: string;
  hostLabel: string;
  cwd?: string;
  createdAt?: string;
}

export interface SessionMessageOrigin extends MessageOrigin {
  kind: "session";
  session: SessionOriginRef & {
    tool: "send_to_session" | "new_session";
    delivery: "prompt" | "steer" | "followUp";
  };
}

export interface GithubMessageOrigin extends MessageOrigin {
  kind: "github";
  github: {
    repo: string;
    number: number;
    target: "pr" | "issue" | "workflow" | "run";
    url: string;
    events: Array<{ kind: string; author?: string; bot?: boolean; state?: string }>;
  };
}

/** A wake-up the session's agent set for itself (lib/wakeups/), sent by omp-web as a new turn. `dueAt` is the planned time, kept when the user triggered it early. */
export interface WakeupMessageOrigin extends MessageOrigin {
  kind: "wakeup";
  wakeup: {
    id: string;
    dueAt: string;
    setAt: string;
    early?: true;
  };
}

/** A scheduled job run (lib/jobs/), sent by omp-web as a new turn. `dueAt` is the planned slot, kept when the user started it or it ran late. */
export interface JobMessageOrigin extends MessageOrigin {
  kind: "job";
  job: {
    id: string;
    runId: string;
    name: string;
    dueAt: string;
    late?: true;
    manual?: true;
  };
}

export interface MessageOrigin {
  v: 1;
  kind: string;
  sentAt: string;
  session?: SessionMessageOrigin["session"];
  github?: GithubMessageOrigin["github"];
  wakeup?: WakeupMessageOrigin["wakeup"];
  job?: JobMessageOrigin["job"];
}

const encoder = new TextEncoder();
const DELIVERIES: Record<string, true> = { prompt: true, steer: true, followUp: true };
const GITHUB_TARGETS: Record<string, true> = { pr: true, issue: true, workflow: true, run: true };
const DELIVERY_LABELS: Record<SessionMessageOrigin["session"]["delivery"], string> = {
  prompt: "new turn",
  steer: "steer",
  followUp: "follow-up",
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isoString(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validHttpUrl(value: unknown): value is string {
  if (!nonempty(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function common(value: Record<string, unknown>): value is Record<string, unknown> & { v: 1; kind: string; sentAt: string } {
  return value.v === 1 && nonempty(value.kind) && nonempty(value.sentAt) && Number.isFinite(Date.parse(value.sentAt));
}

function sessionOrigin(value: Record<string, unknown>): SessionMessageOrigin | null {
  const session = value.session;
  if (!record(session) || !nonempty(session.id) || !nonempty(session.hostId) || !nonempty(session.hostLabel)
    || !(session.name === null || typeof session.name === "string") || !optionalString(session.cwd)
    || !optionalString(session.createdAt) || (session.createdAt !== undefined && !Number.isFinite(Date.parse(session.createdAt)))
    || (session.tool !== "send_to_session" && session.tool !== "new_session")
    || typeof session.delivery !== "string" || !Object.hasOwn(DELIVERIES, session.delivery)) return null;
  return {
    v: 1,
    kind: "session",
    sentAt: value.sentAt as string,
    session: {
      id: session.id,
      name: session.name,
      hostId: session.hostId,
      hostLabel: session.hostLabel,
      ...(session.cwd === undefined ? {} : { cwd: session.cwd }),
      ...(session.createdAt === undefined ? {} : { createdAt: session.createdAt }),
      tool: session.tool,
      delivery: session.delivery as SessionMessageOrigin["session"]["delivery"],
    },
  };
}

function githubOrigin(value: Record<string, unknown>): GithubMessageOrigin | null {
  const github = value.github;
  if (!record(github) || !nonempty(github.repo) || !Number.isInteger(github.number) || (github.number as number) < 1
    || typeof github.target !== "string" || !Object.hasOwn(GITHUB_TARGETS, github.target) || !validHttpUrl(github.url)
    || !Array.isArray(github.events) || github.events.length > 20) return null;
  const events: GithubMessageOrigin["github"]["events"] = [];
  for (const event of github.events) {
    if (!record(event) || !nonempty(event.kind) || !optionalString(event.author) || !optionalString(event.state)
      || !(event.bot === undefined || typeof event.bot === "boolean")) return null;
    events.push({
      kind: event.kind,
      ...(event.author === undefined ? {} : { author: event.author }),
      ...(event.bot === undefined ? {} : { bot: event.bot }),
      ...(event.state === undefined ? {} : { state: event.state }),
    });
  }
  return {
    v: 1,
    kind: "github",
    sentAt: value.sentAt as string,
    github: {
      repo: github.repo,
      number: github.number as number,
      target: github.target as GithubMessageOrigin["github"]["target"],
      url: github.url,
      events,
    },
  };
}

/** Without its payload the wake-up still stands on its kind: a daemon from before it strips what it does not know. A malformed payload is dropped like the others. */
function wakeupOrigin(value: Record<string, unknown>): MessageOrigin | null {
  const wakeup = value.wakeup;
  if (wakeup === undefined) return { v: 1, kind: "wakeup", sentAt: value.sentAt as string };
  if (!record(wakeup) || !nonempty(wakeup.id) || !isoString(wakeup.dueAt) || !isoString(wakeup.setAt)
    || (wakeup.early !== undefined && wakeup.early !== true)) return null;
  return {
    v: 1,
    kind: "wakeup",
    sentAt: value.sentAt as string,
    wakeup: { id: wakeup.id, dueAt: wakeup.dueAt, setAt: wakeup.setAt, ...(wakeup.early === true ? { early: true } : {}) },
  };
}

/** The same for a scheduled job's run: a payload-less daemon keeps the kind, and a malformed one is dropped. */
function jobOrigin(value: Record<string, unknown>): MessageOrigin | null {
  const job = value.job;
  if (job === undefined) return { v: 1, kind: "job", sentAt: value.sentAt as string };
  if (!record(job) || !nonempty(job.id) || !nonempty(job.runId) || !nonempty(job.name) || !isoString(job.dueAt)
    || (job.late !== undefined && job.late !== true) || (job.manual !== undefined && job.manual !== true)) return null;
  return {
    v: 1,
    kind: "job",
    sentAt: value.sentAt as string,
    job: {
      id: job.id,
      runId: job.runId,
      name: job.name,
      dueAt: job.dueAt,
      ...(job.late === true ? { late: true } : {}),
      ...(job.manual === true ? { manual: true } : {}),
    },
  };
}

export function parseMessageOrigin(value: unknown): MessageOrigin | null {
  if (!record(value)) return null;
  try {
    if (encoder.encode(JSON.stringify(value)).length > ORIGIN_MAX_BYTES) return null;
  } catch {
    return null;
  }
  if (!common(value)) return null;
  if (value.kind === "session") return sessionOrigin(value);
  if (value.kind === "github") return githubOrigin(value);
  if (value.kind === "wakeup") return wakeupOrigin(value);
  if (value.kind === "job") return jobOrigin(value);
  return { v: 1, kind: value.kind, sentAt: value.sentAt };
}

export function formatSessionOriginHeader(origin: MessageOrigin): string {
  if (origin.kind !== "session" || !origin.session) throw new Error("A session origin is required");
  const { id, name, hostLabel, delivery } = origin.session;
  const source = name ? `omp-web session ${JSON.stringify(name)}` : "an unnamed omp-web session";
  const host = hostLabel.replace(/[\r\n,\]]+/g, " ").trim();
  return `[Message from ${source} (session id ${id}, host ${host}, delivery ${DELIVERY_LABELS[delivery]}).\nIt was sent by another agent session, not by the user. Reply with send_to_session to that session id.]`;
}

/** The first paragraph of a scheduled job's prompt (lib/jobs/runner.ts): the job's name as a JSON string, then the slot's local ISO time. */
export function formatJobHeader(name: string, dueIso: string): string {
  return `[Scheduled job ${JSON.stringify(name)}, due ${dueIso}. Sent by omp-web, not typed by the user. Nobody is watching: decide small things yourself. End your last answer with one line: "Result: <one short sentence>", "No change: <one short sentence>" or "Failed: <one short sentence>".]`;
}

const SESSION_HEADER_RE = /^\[Message from (?:omp-web session "(?:[^"\\]|\\.)*"|an unnamed omp-web session) \(session id [^,\r\n]+, host [^,\r\n]+, delivery (?:new turn|steer|follow-up)\)\.\nIt was sent by another agent session, not by the user\. Reply with send_to_session to that session id\.\]/;
const LOCAL_ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})/.source;
/** The first paragraph of a wake-up's note (lib/wakeups/runner.ts `formatWakeupMessage`), with each optional sentence it may carry. */
const WAKEUP_HEADER_RE = new RegExp(
  `^\\[Wake-up you set for yourself on \\d{4}-\\d{2}-\\d{2} at \\d{2}:\\d{2}, due ${LOCAL_ISO}\\. Sent by omp-web, not typed by the user\\.`
  + `(?: omp-web could not send it on time; it is now ${LOCAL_ISO}\\.)?(?: The user triggered it early, at ${LOCAL_ISO}\\.)?\\]`,
);
/** The header `formatJobHeader` writes; the name is one JSON string, so quotes and backslashes inside it match as escapes. */
const JOB_HEADER_RE = new RegExp(
  `^\\[Scheduled job "(?:[^"\\\\]|\\\\.)*", due ${LOCAL_ISO}\\. Sent by omp-web, not typed by the user\\.`
  + ` Nobody is watching: decide small things yourself\\. End your last answer with one line: "Result: <one short sentence>", "No change: <one short sentence>" or "Failed: <one short sentence>"\\.\\]`,
);

export function splitOriginHeader(text: string): { header: string; body: string } | null {
  const match = SESSION_HEADER_RE.exec(text) ?? WAKEUP_HEADER_RE.exec(text) ?? JOB_HEADER_RE.exec(text);
  if (!match || text.slice(match[0].length, match[0].length + 2) !== "\n\n") return null;
  return { header: match[0], body: text.slice(match[0].length + 2) };
}
