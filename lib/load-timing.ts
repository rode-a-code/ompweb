// Shared schema and server helpers for load timings. A stored record has no
// free strings: every string is a member of one of the enums below, the rest
// are numbers and booleans (plus the server's own timestamp). No Node or
// browser APIs here, so both the client and the API routes can import it.

export const LOAD_TIMING_VERSION = 1;

export const LOAD_KINDS = ["app", "session"] as const;
export type LoadKind = (typeof LOAD_KINDS)[number];

/** The API routes the load path calls, mapped from the URL in the browser. */
export const LOAD_ROUTES = ["sessions", "projects", "session", "session-context", "session-state"] as const;
export type LoadRoute = (typeof LOAD_ROUTES)[number];

/** Server-Timing span names. `saved-used` has no length: it marks a session answer that left out the rows the
 *  browser's saved copy already held. */
export const LOAD_SPANS = ["host-list", "running", "pins", "serialise", "host-lookup", "host-read", "agent-state", "saved-used"] as const;
export type LoadSpan = (typeof LOAD_SPANS)[number];

/** Marks placed by the sidebar and the session hook. `transcript-live`: the server's answer is parsed;
 * `transcript-painted`: React has put it on the screen. */
export const LOAD_MARKS = ["list-cached", "projects-cached", "list-live", "projects-live", "transcript-cached", "transcript-live", "transcript-painted"] as const;
export type LoadMark = (typeof LOAD_MARKS)[number];

/** Navigation Timing phases, in milliseconds. */
export const LOAD_PHASE_KEYS = [
  "redirectMs",
  "dnsMs",
  "connectMs",
  "tlsMs",
  "requestMs",
  "responseMs",
  "domInteractiveMs",
  "domContentLoadedMs",
  "loadMs",
] as const;
export type LoadPhaseKey = (typeof LOAD_PHASE_KEYS)[number];
export type LoadPhases = Partial<Record<LoadPhaseKey, number>>;

export interface LoadSpanSample {
  span: LoadSpan;
  ms: number;
}

export interface LoadRouteSample {
  route: LoadRoute;
  /** When the request started, relative to the record's start. */
  startMs: number;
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

export interface LoadMarkSample {
  mark: LoadMark;
  /** When the mark was placed, relative to the record's start. */
  atMs: number;
}

export interface LoadTimingRecord {
  version: number;
  kind: LoadKind;
  /** Stamped by the server when the record is stored. */
  serverAt: number;
  complete: boolean;
  durationMs: number;
  phases: LoadPhases;
  routes: LoadRouteSample[];
  marks: LoadMarkSample[];
}

/** What the browser POSTs; the server rebuilds every field and stamps `serverAt`. */
export interface LoadTimingInput {
  kind: LoadKind;
  complete: boolean;
  durationMs: number;
  phases: LoadPhases;
  routes: LoadRouteSample[];
  marks: LoadMarkSample[];
}

export interface ServerTiming {
  /** Record `span` took `ms` milliseconds. */
  add(span: LoadSpan, ms: number): void;
  /** Run a synchronous step and record its duration under `span`. */
  time<T>(span: LoadSpan, fn: () => T): T;
  /** Run an asynchronous step and record its duration under `span`. */
  timeAsync<T>(span: LoadSpan, fn: () => Promise<T>): Promise<T>;
  spans(): LoadSpanSample[];
  header(): string;
}

/** `Server-Timing` header value for these spans (`name;dur=1.23, ...`). */
export function formatServerTiming(spans: readonly LoadSpanSample[]): string {
  return spans.map((sample) => `${sample.span};dur=${sample.ms}`).join(", ");
}

export function createServerTiming(): ServerTiming {
  const samples: LoadSpanSample[] = [];
  const add = (span: LoadSpan, ms: number) => {
    if (!Number.isFinite(ms)) return;
    samples.push({ span, ms: Math.max(0, Math.round(ms * 100) / 100) });
  };
  return {
    add,
    time(span, fn) {
      const started = performance.now();
      try {
        return fn();
      } finally {
        add(span, performance.now() - started);
      }
    },
    async timeAsync(span, fn) {
      const started = performance.now();
      try {
        return await fn();
      } finally {
        add(span, performance.now() - started);
      }
    },
    spans: () => samples.map((sample) => ({ ...sample })),
    header: () => formatServerTiming(samples),
  };
}

/** Attach the timing collector's `Server-Timing` header to a response. */
export function withServerTiming(response: Response, timing: ServerTiming): Response {
  const header = timing.header();
  if (header) response.headers.set("Server-Timing", header);
  return response;
}
