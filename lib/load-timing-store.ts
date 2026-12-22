// Server-side store for load timings: `<agent dir>/omp-web/load-timings.jsonl`.
// Same location, rotation and owner-only mode as transport-metrics.ts, but
// every record is rebuilt field by field from the schema so no free string
// (path, session id, title, host id, user agent) can ever be stored.

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "./omp/paths";
import { isRecord } from "./type-guards";
import {
  LOAD_KINDS,
  LOAD_MARKS,
  LOAD_PHASE_KEYS,
  LOAD_ROUTES,
  LOAD_SPANS,
  LOAD_TIMING_VERSION,
  type LoadKind,
  type LoadMarkSample,
  type LoadPhases,
  type LoadRouteSample,
  type LoadSpanSample,
  type LoadTimingRecord,
} from "./load-timing";

const ROTATE_BYTES = 2 * 1024 * 1024;
const MAX_READ_RECORDS = 200;
const MAX_ROUTES = 32;
const MAX_MARKS = 32;
const MAX_SPANS = 16;
const MAX_DURATION_MS = 86_400_000;
const MAX_BYTES = 2 ** 40;

export function loadTimingsPath(): string {
  return join(getAgentDir(), "omp-web", "load-timings.jsonl");
}

function nonNegative(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(value, max) : undefined;
}

function enumValue<T extends string>(allowed: readonly T[], value: unknown): T | undefined {
  return typeof value === "string" ? allowed.find((item) => item === value) : undefined;
}

function sanitizeSpans(value: unknown): LoadSpanSample[] {
  if (!Array.isArray(value)) return [];
  const spans: LoadSpanSample[] = [];
  for (const item of value) {
    if (spans.length >= MAX_SPANS) break;
    if (!isRecord(item)) continue;
    const span = enumValue(LOAD_SPANS, item.span);
    const ms = nonNegative(item.ms, MAX_DURATION_MS);
    if (!span || ms === undefined) continue;
    spans.push({ span, ms });
  }
  return spans;
}

function sanitizeRoutes(value: unknown): LoadRouteSample[] {
  if (!Array.isArray(value)) return [];
  const routes: LoadRouteSample[] = [];
  for (const item of value) {
    if (routes.length >= MAX_ROUTES) break;
    if (!isRecord(item)) continue;
    const route = enumValue(LOAD_ROUTES, item.route);
    if (!route) continue;
    const sample: LoadRouteSample = {
      route,
      startMs: nonNegative(item.startMs, MAX_DURATION_MS) ?? 0,
      durationMs: nonNegative(item.durationMs, MAX_DURATION_MS) ?? 0,
      server: sanitizeSpans(item.server),
    };
    const dnsMs = nonNegative(item.dnsMs, MAX_DURATION_MS);
    const connectMs = nonNegative(item.connectMs, MAX_DURATION_MS);
    const waitMs = nonNegative(item.waitMs, MAX_DURATION_MS);
    const downloadMs = nonNegative(item.downloadMs, MAX_DURATION_MS);
    const transferBytes = nonNegative(item.transferBytes, MAX_BYTES);
    const encodedBytes = nonNegative(item.encodedBytes, MAX_BYTES);
    const decodedBytes = nonNegative(item.decodedBytes, MAX_BYTES);
    if (dnsMs !== undefined) sample.dnsMs = dnsMs;
    if (connectMs !== undefined) sample.connectMs = connectMs;
    if (waitMs !== undefined) sample.waitMs = waitMs;
    if (downloadMs !== undefined) sample.downloadMs = downloadMs;
    if (transferBytes !== undefined) sample.transferBytes = transferBytes;
    if (encodedBytes !== undefined) sample.encodedBytes = encodedBytes;
    if (decodedBytes !== undefined) sample.decodedBytes = decodedBytes;
    routes.push(sample);
  }
  return routes;
}

function sanitizeMarks(value: unknown): LoadMarkSample[] {
  if (!Array.isArray(value)) return [];
  const marks: LoadMarkSample[] = [];
  for (const item of value) {
    if (marks.length >= MAX_MARKS) break;
    if (!isRecord(item)) continue;
    const mark = enumValue(LOAD_MARKS, item.mark);
    const atMs = nonNegative(item.atMs, MAX_DURATION_MS);
    if (!mark || atMs === undefined) continue;
    marks.push({ mark, atMs });
  }
  return marks;
}

function sanitizePhases(value: unknown): LoadPhases {
  const phases: LoadPhases = {};
  if (!isRecord(value)) return phases;
  for (const key of LOAD_PHASE_KEYS) {
    const ms = nonNegative(value[key], MAX_DURATION_MS);
    if (ms !== undefined) phases[key] = ms;
  }
  return phases;
}

/** Rebuild one record from the schema; returns null when the kind is missing or unknown. */
export function sanitizeLoadTimingRecord(value: unknown, serverAt: number): LoadTimingRecord | null {
  if (!isRecord(value)) return null;
  const kind: LoadKind | undefined = enumValue(LOAD_KINDS, value.kind);
  if (!kind) return null;
  return {
    version: LOAD_TIMING_VERSION,
    kind,
    serverAt,
    complete: value.complete === true,
    durationMs: nonNegative(value.durationMs, MAX_DURATION_MS) ?? 0,
    phases: sanitizePhases(value.phases),
    routes: sanitizeRoutes(value.routes),
    marks: sanitizeMarks(value.marks),
  };
}

/** Rebuild, stamp with the server clock and append one record; returns null when invalid. */
export function appendLoadTiming(value: unknown, now = Date.now()): LoadTimingRecord | null {
  const record = sanitizeLoadTimingRecord(value, now);
  if (!record) return null;
  const file = loadTimingsPath();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    if (statSync(file).size > ROTATE_BYTES) renameSync(file, `${file}.1`);
  } catch (error) {
    if (!(isRecord(error) && error.code === "ENOENT")) throw error;
  }
  appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return record;
}

/** The newest stored records first, rebuilt from the schema; malformed lines are skipped. */
export function readLoadTimings(limit = 50): LoadTimingRecord[] {
  const cap = Math.min(Math.max(Math.floor(limit) || 0, 1), MAX_READ_RECORDS);
  let text: string;
  try {
    text = readFileSync(loadTimingsPath(), "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return [];
    throw error;
  }
  const records: LoadTimingRecord[] = [];
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0 && records.length < cap; index -= 1) {
    const line = lines[index].trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const serverAt = nonNegative(parsed.serverAt, Number.MAX_SAFE_INTEGER) ?? Date.now();
    const record = sanitizeLoadTimingRecord(parsed, serverAt);
    if (record) records.push(record);
  }
  return records;
}
