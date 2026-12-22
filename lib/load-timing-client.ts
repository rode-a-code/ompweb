// Browser load-timing recorder: one record per app load and one per session
// open. Records carry only schema enums and numbers — never a URL, session id,
// path, title or other free string. Resource URLs are mapped to a route enum
// here and dropped.

import { isRecord } from "./type-guards";
import {
  LOAD_MARKS,
  LOAD_SPANS,
  type LoadKind,
  type LoadMark,
  type LoadMarkSample,
  type LoadPhaseKey,
  type LoadPhases,
  type LoadRoute,
  type LoadRouteSample,
  type LoadSpanSample,
  type LoadTimingInput,
} from "./load-timing";

/** A session starts loading: everything it requests from here to `transcript-painted` is one record. */
export function startSessionLoad(): void {
  if (!canRecord()) return;
  ensureStarted();
  const now = performance.now();
  // Opening another session first ends the one still loading.
  if (session) finishSession(session, false, now);
  const draft: SessionDraft = { startedAt: now, marks: [] };
  draft.timer = startTimer(() => finishSession(draft, false, performance.now()), FLUSH_TIMEOUT_MS);
  session = draft;
}

/** Record a load-path mark. Safe to call on the server (no-op) and in tests. */
export function markLoad(name: LoadMark): void {
  if (!canRecord() || !LOAD_MARKS.includes(name)) return;
  ensureStarted();
  const now = performance.now();
  if (name === "transcript-cached" || name === "transcript-live" || name === "transcript-painted") {
    if (!session) return;
    session.marks.push({ mark: name, at: now });
    if (name === "transcript-painted") finishSession(session, true, now);
    return;
  }
  // list/projects marks belong to the app load record, which ends once both are live.
  if (app.finished) return;
  app.marks.push({ mark: name, at: now });
  if (["list-live", "projects-live"].every((live) => app.marks.some((mark) => mark.mark === live))) finishApp(true, now);
}

function canRecord(): boolean {
  return typeof window !== "undefined" && typeof performance !== "undefined" && typeof performance.now === "function";
}

const FLUSH_TIMEOUT_MS = 60_000;
/** The browser may report a request's timing a moment after its response was used. */
const RESOURCE_GRACE_MS = 1_000;
const MAX_ROUTE_SAMPLES = 32;
const MAX_MARK_SAMPLES = 32;
const MAX_SPANS_PER_ROUTE = 16;
const MAX_RESOURCE_LOG = 128;
const MAX_DURATION_MS = 86_400_000;

interface RawRouteSample {
  route: LoadRoute;
  /** In-memory dedupe key only; never copied into a record. */
  key: string;
  startTime: number;
  durationMs: number;
  dnsMs?: number;
  connectMs?: number;
  waitMs?: number;
  downloadMs?: number;
  transferBytes?: number;
  encodedBytes?: number;
  decodedBytes?: number;
  server: LoadSpanSample[];
}

interface DraftMark {
  mark: LoadMark;
  /** Raw performance.now() value; converted relative to the record start on flush. */
  at: number;
}

interface AppDraft {
  marks: DraftMark[];
  finished: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface SessionDraft {
  /** Raw performance.now() value when the open began. */
  startedAt: number;
  marks: DraftMark[];
  timer?: ReturnType<typeof setTimeout>;
}

let started = false;
let app: AppDraft = { marks: [], finished: false };
let session: SessionDraft | null = null;
let observer: PerformanceObserver | null = null;
const resourceLog: RawRouteSample[] = [];
const seenResourceKeys = new Set<string>();
/** Requests started up to here were dropped from `resourceLog`. */
let droppedUntil = -1;
const pendingPosts = new Set<ReturnType<typeof setTimeout>>();

function startTimer(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(callback, delayMs);
  if (isRecord(timer) && typeof timer.unref === "function") timer.unref();
  return timer;
}

function ensureStarted(): void {
  if (started) return;
  started = true;
  app.timer = startTimer(() => finishApp(false, performance.now()), FLUSH_TIMEOUT_MS);
  installObserver();
  collectResourceEntries();
}

function installObserver(): void {
  if (observer || typeof PerformanceObserver === "undefined") return;
  try {
    observer = new PerformanceObserver((list) => {
      for (const raw of list.getEntries()) {
        const entry = raw as PerformanceResourceTiming; // a resource observer only delivers resource entries
        addResourceEntry(entry);
      }
    });
    observer.observe({ type: "resource", buffered: true });
  } catch {
    // An environment without buffered resource observation still records marks.
    observer = null;
  }
}

function collectResourceEntries(): void {
  if (typeof performance.getEntriesByType !== "function") return;
  for (const raw of performance.getEntriesByType("resource")) {
    const entry = raw as PerformanceResourceTiming; // resource entries carry the timing fields read below
    addResourceEntry(entry);
  }
}

/** Map a resource URL to the route enum; anything else is dropped. */
export function routeForUrl(url: string): LoadRoute | null {
  let pathname: string;
  try {
    pathname = new URL(url, typeof location !== "undefined" ? location.href : "http://localhost/").pathname;
  } catch {
    return null;
  }
  if (pathname === "/api/sessions") return "sessions";
  if (pathname === "/api/projects") return "projects";
  // A session id, so /api/sessions/search and /api/sessions/archive are not counted as opens.
  const session = /^\/api\/sessions\/[0-9a-f]{8}-[0-9a-f-]{27}(\/context|\/state)?$/i.exec(pathname);
  if (session) return session[1] === "/context" ? "session-context" : session[1] === "/state" ? "session-state" : "session";
  return null;
}

function nonNegative(value: number): number | undefined {
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseServerSpans(timing: readonly PerformanceServerTiming[] | undefined): LoadSpanSample[] {
  const spans: LoadSpanSample[] = [];
  if (!Array.isArray(timing)) return spans;
  for (const entry of timing) {
    if (spans.length >= MAX_SPANS_PER_ROUTE) break;
    const span = LOAD_SPANS.find((known) => known === entry.name);
    const ms = nonNegative(entry.duration);
    if (!span || ms === undefined) continue;
    spans.push({ span, ms: Math.round(ms * 100) / 100 });
  }
  return spans;
}

function addResourceEntry(entry: PerformanceResourceTiming): void {
  if (!entry || typeof entry.name !== "string") return;
  const route = routeForUrl(entry.name);
  if (!route) return;
  const key = `${entry.name}|${entry.startTime}`;
  const startTime = nonNegative(entry.startTime) ?? 0;
  if (startTime <= droppedUntil || seenResourceKeys.has(key)) return;
  seenResourceKeys.add(key);
  const dnsMs = entry.domainLookupEnd > entry.domainLookupStart ? nonNegative(entry.domainLookupEnd - entry.domainLookupStart) : undefined;
  const connectMs = entry.connectEnd > entry.connectStart ? nonNegative(entry.connectEnd - entry.connectStart) : undefined;
  const waitMs = entry.responseStart > 0 && entry.requestStart > 0 ? nonNegative(entry.responseStart - entry.requestStart) : undefined;
  const downloadMs = entry.responseStart > 0 ? nonNegative(entry.responseEnd - entry.responseStart) : undefined;
  const transferBytes = nonNegative(entry.transferSize);
  const encodedBytes = nonNegative(entry.encodedBodySize);
  const decodedBytes = nonNegative(entry.decodedBodySize);
  const sample: RawRouteSample = {
    route,
    key,
    startTime,
    durationMs: nonNegative(entry.duration) ?? 0,
    ...(dnsMs !== undefined ? { dnsMs } : {}),
    ...(connectMs !== undefined ? { connectMs } : {}),
    ...(waitMs !== undefined ? { waitMs } : {}),
    ...(downloadMs !== undefined ? { downloadMs } : {}),
    ...(transferBytes !== undefined ? { transferBytes } : {}),
    ...(encodedBytes !== undefined ? { encodedBytes } : {}),
    ...(decodedBytes !== undefined ? { decodedBytes } : {}),
    server: parseServerSpans(entry.serverTiming),
  };
  resourceLog.push(sample);
  if (resourceLog.length > MAX_RESOURCE_LOG) {
    const dropped = resourceLog.shift();
    if (dropped) {
      seenResourceKeys.delete(dropped.key);
      // The browser's own buffer still lists it: do not take it in again over a newer one.
      droppedUntil = Math.max(droppedUntil, dropped.startTime);
    }
  }
}

function isSessionRoute(route: LoadRoute): boolean {
  return route === "session" || route === "session-context" || route === "session-state";
}

function routesFor(recordStart: number, recordEnd: number, kind: LoadKind): LoadRouteSample[] {
  const selected = resourceLog
    .filter((sample) => sample.startTime >= recordStart && sample.startTime <= recordEnd
      && isSessionRoute(sample.route) === (kind === "session"))
    .sort((a, b) => a.startTime - b.startTime)
    .slice(-MAX_ROUTE_SAMPLES);
  return selected.map((sample) => ({
    route: sample.route,
    startMs: Math.max(0, Math.round((sample.startTime - recordStart) * 100) / 100),
    durationMs: Math.round(sample.durationMs * 100) / 100,
    ...(sample.dnsMs !== undefined ? { dnsMs: Math.round(sample.dnsMs * 100) / 100 } : {}),
    ...(sample.connectMs !== undefined ? { connectMs: Math.round(sample.connectMs * 100) / 100 } : {}),
    ...(sample.waitMs !== undefined ? { waitMs: Math.round(sample.waitMs * 100) / 100 } : {}),
    ...(sample.downloadMs !== undefined ? { downloadMs: Math.round(sample.downloadMs * 100) / 100 } : {}),
    ...(sample.transferBytes !== undefined ? { transferBytes: sample.transferBytes } : {}),
    ...(sample.encodedBytes !== undefined ? { encodedBytes: sample.encodedBytes } : {}),
    ...(sample.decodedBytes !== undefined ? { decodedBytes: sample.decodedBytes } : {}),
    server: sample.server.slice(0, MAX_SPANS_PER_ROUTE),
  }));
}

function readNavigationPhases(): LoadPhases {
  if (typeof performance.getEntriesByType !== "function") return {};
  const entry = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined; // the browser's own navigation entry
  if (!entry) return {};
  const phases: LoadPhases = {};
  const set = (key: LoadPhaseKey, value: number) => {
    const ms = nonNegative(value);
    if (ms !== undefined && ms > 0) phases[key] = Math.round(ms * 100) / 100;
  };
  set("redirectMs", entry.redirectEnd - entry.redirectStart);
  set("dnsMs", entry.domainLookupEnd - entry.domainLookupStart);
  set("connectMs", entry.connectEnd - entry.connectStart);
  if (entry.secureConnectionStart > 0) set("tlsMs", entry.connectEnd - entry.secureConnectionStart);
  set("requestMs", entry.responseStart - entry.requestStart);
  set("responseMs", entry.responseEnd - entry.responseStart);
  set("domInteractiveMs", entry.domInteractive);
  set("domContentLoadedMs", entry.domContentLoadedEventEnd);
  set("loadMs", entry.loadEventEnd);
  return phases;
}

function marksFor(marks: readonly DraftMark[], recordStart: number): LoadMarkSample[] {
  return marks.slice(-MAX_MARK_SAMPLES).map((mark) => ({
    mark: mark.mark,
    atMs: Math.max(0, Math.round((mark.at - recordStart) * 100) / 100),
  }));
}

function roundDuration(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(Math.min(value, MAX_DURATION_MS) * 100) / 100;
}

function buildRecord(kind: LoadKind, startedAt: number, endedAt: number, marks: readonly DraftMark[], complete: boolean): LoadTimingInput {
  collectResourceEntries();
  return {
    kind,
    complete,
    durationMs: roundDuration(endedAt - startedAt),
    phases: kind === "app" ? readNavigationPhases() : {},
    routes: routesFor(startedAt, endedAt, kind),
    marks: marksFor(marks, startedAt),
  };
}

function postRecord(record: LoadTimingInput): void {
  if (typeof fetch !== "function") return;
  try {
    void fetch("/api/load-timings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(record),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Recording a load timing must never break the load.
  }
}

/** Post once the browser had time to report the record's last request. */
function postSoon(kind: LoadKind, startedAt: number, endedAt: number, marks: readonly DraftMark[], complete: boolean): void {
  const timer = startTimer(() => {
    pendingPosts.delete(timer);
    postRecord(buildRecord(kind, startedAt, endedAt, marks, complete));
  }, RESOURCE_GRACE_MS);
  pendingPosts.add(timer);
}

function finishApp(complete: boolean, now: number): void {
  if (app.finished) return;
  app.finished = true;
  clearTimeout(app.timer);
  postSoon("app", 0, now, app.marks, complete);
}

function finishSession(draft: SessionDraft, complete: boolean, now: number): void {
  if (session !== draft) return;
  session = null;
  clearTimeout(draft.timer);
  postSoon("session", draft.startedAt, now, draft.marks, complete);
}

/** Test-only reset of the module's in-flight records and observer. */
export function resetLoadTimingsForTests(): void {
  clearTimeout(app.timer);
  clearTimeout(session?.timer);
  for (const timer of pendingPosts) clearTimeout(timer);
  pendingPosts.clear();
  observer?.disconnect();
  observer = null;
  started = false;
  app = { marks: [], finished: false };
  session = null;
  resourceLog.length = 0;
  seenResourceKeys.clear();
  droppedUntil = -1;
}
