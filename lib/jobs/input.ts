import { isTimeZone } from "./schedule";
import { isRecord } from "../type-guards";
import {
  DEFAULT_MAX_COST,
  DEFAULT_MAX_MINUTES,
  MAX_EVERY_MINUTES,
  MAX_JOB_COST,
  MAX_JOB_MINUTES,
  MAX_JOB_NAME,
  MAX_JOB_PROMPT,
  MIN_EVERY_MINUTES,
  MIN_JOB_COST,
  MIN_JOB_MINUTES,
  type JobInput,
  type JobSchedule,
} from "./types";

export type JobInputResult =
  | { ok: true; input: JobInput }
  | { ok: false; field: string; error: string };

const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const ONE_LINE_RE = /[\r\n\u2028\u2029]/;

type ScheduleResult = { ok: true; schedule: JobSchedule } | { ok: false; error: string };

function trimmed(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() : undefined;
}

function fail(field: string, error: string): JobInputResult {
  return { ok: false, field, error };
}

function parseSchedule(value: unknown, now: number, keepPast: JobSchedule | undefined): ScheduleResult {
  if (!isRecord(value)) return { ok: false, error: "When is required." };
  if (value.kind === "days") {
    if (!Array.isArray(value.days) || value.days.length === 0) return { ok: false, error: "Choose at least one day." };
    const days = new Set<number>();
    for (const day of value.days) {
      if (typeof day !== "number" || !Number.isInteger(day) || day < 0 || day > 6) {
        return { ok: false, error: "Days must be whole numbers from 0 (Sunday) to 6 (Saturday)." };
      }
      days.add(day);
    }
    const time = trimmed(value.time);
    if (!time || !TIME_RE.test(time)) return { ok: false, error: "Time must be HH:MM." };
    return { ok: true, schedule: { kind: "days", days: [...days].sort((a, b) => a - b), time } };
  }
  if (value.kind === "every") {
    const minutes = value.minutes;
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < MIN_EVERY_MINUTES || minutes > MAX_EVERY_MINUTES) {
      return { ok: false, error: `Every must be ${MIN_EVERY_MINUTES} to ${MAX_EVERY_MINUTES} minutes.` };
    }
    return { ok: true, schedule: { kind: "every", minutes } };
  }
  if (value.kind === "once") {
    const at = value.at;
    if (typeof at !== "number" || !Number.isSafeInteger(at) || Number.isNaN(new Date(at).getTime())) {
      return { ok: false, error: "A valid date and time is required." };
    }
    const kept = keepPast?.kind === "once" && keepPast.at === at;
    if (at <= now && !kept) return { ok: false, error: "The time must be in the future." };
    return { ok: true, schedule: { kind: "once", at } };
  }
  return { ok: false, error: "Choose a schedule." };
}

export function parseJobInput(value: unknown, now: number, keepPast?: JobSchedule): JobInputResult {
  if (!isRecord(value)) return fail("name", "The job must be an object.");

  const name = trimmed(value.name);
  if (!name) return fail("name", "Name is required.");
  if (name.length > MAX_JOB_NAME) return fail("name", `Name must be at most ${MAX_JOB_NAME} characters.`);
  if (ONE_LINE_RE.test(name)) return fail("name", "Name must be one line.");

  const prompt = trimmed(value.prompt);
  if (!prompt) return fail("prompt", "Prompt is required.");
  if (prompt.length > MAX_JOB_PROMPT) return fail("prompt", `Prompt must be at most ${MAX_JOB_PROMPT} characters.`);

  const parsedSchedule = parseSchedule(value.schedule, now, keepPast);
  if (!parsedSchedule.ok) return fail("schedule", parsedSchedule.error);
  const schedule = parsedSchedule.schedule;

  const timeZone = trimmed(value.timeZone);
  if (!isTimeZone(timeZone)) return fail("timeZone", "Choose a valid time zone.");

  const whereText = trimmed(value.where);
  let where: JobInput["where"];
  if (whereText === "new" || whereText === "same") where = whereText;
  else return fail("where", "Choose where the job runs.");

  const hostId = trimmed(value.hostId);
  if (!hostId) return fail("hostId", "Choose a host.");
  const cwd = trimmed(value.cwd);
  if (!cwd) return fail("cwd", "Choose a folder.");

  let model: JobInput["model"];
  let thinkingLevel: string | undefined;
  if (value.model !== undefined && value.model !== null) {
    if (!isRecord(value.model)) return fail("model", "Choose a valid model.");
    const provider = trimmed(value.model.provider);
    const modelId = trimmed(value.model.modelId);
    if (!provider || !modelId) return fail("model", "Choose a valid model.");
    model = { provider, modelId };
  }
  if (value.thinkingLevel !== undefined && value.thinkingLevel !== null) {
    const level = trimmed(value.thinkingLevel);
    if (!level) return fail("thinkingLevel", "Choose a valid thinking level.");
    thinkingLevel = level;
  }

  const tellsText = trimmed(value.tells);
  let tells: JobInput["tells"];
  if (tellsText === "always" || tellsText === "changed" || tellsText === "failed" || tellsText === "never") tells = tellsText;
  else return fail("tells", "Choose whether the job tells you.");

  if (typeof value.catchUp !== "boolean") return fail("catchUp", "Choose whether missed runs are caught up.");
  const catchUp = value.catchUp;

  let maxMinutes: number | null;
  if (value.maxMinutes === undefined) maxMinutes = DEFAULT_MAX_MINUTES;
  else if (value.maxMinutes === null) maxMinutes = null;
  else {
    const minutes = value.maxMinutes;
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < MIN_JOB_MINUTES || minutes > MAX_JOB_MINUTES) {
      return fail("maxMinutes", `Minutes must be ${MIN_JOB_MINUTES} to ${MAX_JOB_MINUTES}, or off.`);
    }
    maxMinutes = minutes;
  }

  let maxCost: number | null;
  if (value.maxCost === undefined) maxCost = DEFAULT_MAX_COST;
  else if (value.maxCost === null) maxCost = null;
  else {
    const cost = value.maxCost;
    if (typeof cost !== "number" || !Number.isFinite(cost)) return fail("maxCost", `Cost must be $${MIN_JOB_COST} to $${MAX_JOB_COST}, or off.`);
    const rounded = Math.round((cost + Number.EPSILON) * 100) / 100;
    if (!(rounded >= MIN_JOB_COST && rounded <= MAX_JOB_COST)) return fail("maxCost", `Cost must be $${MIN_JOB_COST} to $${MAX_JOB_COST}, or off.`);
    maxCost = rounded;
  }

  const input: JobInput = {
    name,
    prompt,
    schedule,
    timeZone,
    where,
    hostId,
    cwd,
    ...(model === undefined ? {} : { model }),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    tells,
    catchUp,
    maxMinutes,
    maxCost,
  };
  return { ok: true, input };
}
