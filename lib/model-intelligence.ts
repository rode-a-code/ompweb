import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { compareVersions, normalizeModelId, parseVersion, releaseDateKey, sortModelEntries, stripModelIdSuffixes } from "./model-order";
import type { ModelListEntry, ModelsData } from "./models-cache";
import { getAgentDir } from "./omp/paths";
import { asNumber, asString, isRecord } from "./type-guards";

/**
 * What `/api/models` knows about a model beyond omp's catalog: models.dev
 * release dates (the model list's order, with a model that has no date yet
 * placed by its lineage and revision) and Artificial Analysis's Intelligence
 * Index per thinking level. Both are fetched in the background at most once a
 * day and kept in `<agentDir>/omp-web/`, so a restart serves them from disk at
 * once and a slow or failing fetch never delays or breaks the model list. The
 * Artificial Analysis key (`AA_API_KEY`, or the one saved from Settings in
 * `aa-api-key.json`) never leaves the server.
 */

const MODELS_DEV_URL = "https://models.dev/api.json";
const INTELLIGENCE_URL = "https://artificialanalysis.ai/api/v2/language/models/free";
const FETCH_TIMEOUT_MS = 30_000;
const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;
/** A failed fetch is not retried on every request; the stored table stays in use until one succeeds. */
const RETRY_AFTER_MS = 60 * 60 * 1000;
/** 200 rows a page; ten pages leave room for years of growth within the free tier's 100 requests a day. */
const MAX_INTELLIGENCE_PAGES = 10;
/** How long a save waits for the score fetch before answering "still loading". */
const SAVE_WAIT_MS = 8_000;
/** Printable ASCII without spaces: what `fetch` takes in a header value (anything else makes it throw, echoing the value). */
const API_KEY_PATTERN = /^[\x21-\x7e]+$/;

/** `{ models.dev provider id: { model id: release date } }`. */
export type ReleaseDates = Record<string, Record<string, string>>;
/** One Artificial Analysis row: a model at one reasoning effort. */
export interface IntelligenceRow {
  name: string;
  slug: string;
  score: number;
}

export interface IntelligenceKeyStatus {
  keySet: boolean;
  /** Where the key comes from: the server's environment, or the file the Settings page saved. */
  source: "env" | "settings" | null;
  /** Whether scores have been fetched with it. */
  scores: boolean;
}

/** How the score fetch with the key just ended (a save waits for it up to 8 s and returns this). */
export type IntelligenceRefresh =
  | { state: "ok"; models: number }
  | { state: "rejected" }
  | { state: "failed" }
  | { state: "loading" };

export interface IntelligenceKeySaveResult extends IntelligenceKeyStatus {
  /** Absent when the key was removed. */
  refresh?: IntelligenceRefresh;
}

/** A failure this module named itself; its message never contains a key. Anything else is logged by name only. */
class SourceError extends Error {
  constructor(message: string, readonly rejected: boolean = false) {
    super(message);
  }
}

/** Whether a key can go into the `x-api-key` header at all. */
export function isValidIntelligenceKey(key: string): boolean {
  return API_KEY_PATTERN.test(key);
}

function dataDir(): string {
  return join(getAgentDir(), "omp-web");
}
function keyFile(): string {
  return join(dataDir(), "aa-api-key.json");
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Atomic write (temp file + rename), owner-only by default. */
function writeJson(file: string, value: unknown, mode: number = 0o600): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode });
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary)) rmSync(temporary, { force: true });
  }
}

function readStoredKey(): string | null {
  const stored = readJson(keyFile());
  return isRecord(stored) ? asString(stored.key)?.trim() || null : null;
}

/** The usable key and where it comes from; an unset, malformed (see isValidIntelligenceKey) or empty key is no key. */
function findIntelligenceKey(): { key: string; source: "env" | "settings" } | null {
  const fromEnv = process.env.AA_API_KEY?.trim();
  if (fromEnv && isValidIntelligenceKey(fromEnv)) return { key: fromEnv, source: "env" };
  const stored = readStoredKey();
  if (stored && isValidIntelligenceKey(stored)) return { key: stored, source: "settings" };
  return null;
}

export function readIntelligenceKey(): string | null {
  return findIntelligenceKey()?.key ?? null;
}

/**
 * Stores the key for this server; an empty string removes it. `AA_API_KEY`
 * still wins. A new key is used right away: the save waits for the score
 * fetch (up to 8 s) and reports what became of it.
 */
export async function saveIntelligenceKey(key: string): Promise<IntelligenceKeySaveResult> {
  if (!key) {
    rmSync(keyFile(), { force: true });
    return { ...intelligenceKeyStatus() };
  }
  writeJson(keyFile(), { key });
  const refresh = await refreshScores();
  return { ...intelligenceKeyStatus(), refresh };
}

/** What the browser may know about the key: never the key itself. */
export function intelligenceKeyStatus(): IntelligenceKeyStatus {
  const found = findIntelligenceKey();
  return {
    keySet: found !== null,
    source: found?.source ?? null,
    scores: current(getState().scores) !== null,
  };
}

/** models.dev/api.json reduced to `{ provider: { id: date } }`; a date that is not `YYYY-MM(-DD)` is skipped. */
export function reduceReleaseDates(value: unknown): ReleaseDates {
  const dates: ReleaseDates = {};
  if (!isRecord(value)) return dates;
  for (const [providerId, provider] of Object.entries(value)) {
    if (!isRecord(provider) || !isRecord(provider.models)) continue;
    const models: Record<string, string> = {};
    for (const [id, model] of Object.entries(provider.models)) {
      const date = isRecord(model) ? asString(model.release_date)?.trim() : undefined;
      if (date && releaseDateKey(date)) models[id] = date;
    }
    if (Object.keys(models).length > 0) dates[providerId] = models;
  }
  return dates;
}

function parseReleaseDates(value: unknown): ReleaseDates | null {
  const dates: ReleaseDates = {};
  if (!isRecord(value)) return null;
  for (const [providerId, models] of Object.entries(value)) {
    if (!isRecord(models)) continue;
    for (const [id, date] of Object.entries(models)) {
      if (typeof date === "string" && releaseDateKey(date)) (dates[providerId] ??= {})[id] = date;
    }
  }
  return Object.keys(dates).length > 0 ? dates : null;
}

/** Rows of one `/language/models/free` page whose Intelligence Index is measured. */
export function parseIntelligenceRows(value: unknown): IntelligenceRow[] {
  if (!isRecord(value) || !Array.isArray(value.data)) return [];
  const rows: IntelligenceRow[] = [];
  for (const item of value.data) {
    if (!isRecord(item)) continue;
    const name = asString(item.name)?.trim();
    // A null index means "not measured".
    const score = isRecord(item.evaluations)
      ? asNumber(item.evaluations.artificial_analysis_intelligence_index)
      : undefined;
    if (name && score !== undefined) rows.push({ name, slug: asString(item.slug) ?? "", score: Math.round(score) });
  }
  return rows;
}

function parseIntelligenceStore(value: unknown): IntelligenceRow[] | null {
  if (!Array.isArray(value)) return null;
  const rows: IntelligenceRow[] = [];
  for (const item of value) {
    const name = isRecord(item) ? asString(item.name) : undefined;
    const slug = isRecord(item) ? asString(item.slug) : undefined;
    const score = isRecord(item) ? asNumber(item.score) : undefined;
    if (name && slug !== undefined && score !== undefined) rows.push({ name, slug, score });
  }
  return rows.length > 0 ? rows : null;
}

async function fetchReleaseDates(): Promise<ReleaseDates> {
  const response = await fetch(MODELS_DEV_URL, {
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new SourceError(`models.dev returned HTTP ${response.status}`);
  const dates = reduceReleaseDates(await response.json());
  if (Object.keys(dates).length === 0) throw new SourceError("models.dev returned no release dates");
  return dates;
}

async function fetchIntelligenceRows(): Promise<IntelligenceRow[] | null> {
  // Without a key there is nothing to fetch with: not a failure, so nothing is logged or retried.
  const key = readIntelligenceKey();
  if (!key) return null;
  const rows: IntelligenceRow[] = [];
  for (let page = 1; page <= MAX_INTELLIGENCE_PAGES; page += 1) {
    const response = await fetch(`${INTELLIGENCE_URL}?page=${page}`, {
      cache: "no-store",
      headers: { Accept: "application/json", "x-api-key": key },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) {
      throw new SourceError(`Artificial Analysis rejected the key (HTTP ${response.status})`, true);
    }
    if (!response.ok) throw new SourceError(`Artificial Analysis returned HTTP ${response.status}`);
    const body: unknown = await response.json();
    rows.push(...parseIntelligenceRows(body));
    if (!isRecord(body) || !isRecord(body.pagination) || body.pagination.has_more !== true) break;
  }
  if (rows.length === 0) throw new SourceError("Artificial Analysis returned no scored models");
  return rows;
}

interface Snapshot<T> {
  path: string;
  fetchedAt: number;
  data: T;
}

/** What one refresh did; "skipped" is a refresh that had nothing to fetch or was replaced by a newer one. */
type RefreshResult =
  | { state: "ok"; count: number }
  | { state: "rejected" }
  | { state: "failed" }
  | { state: "skipped" };

interface Source<T> {
  label: string;
  file: string;
  /** Undefined until first read; null when nothing is stored. */
  stored: Snapshot<T> | null | undefined;
  loadedPath: string | null;
  inFlight: Promise<RefreshResult> | null;
  lastAttemptAt: number;
  parse: (value: unknown) => T | null;
  /** Null when there is nothing to fetch with. */
  fetch: () => Promise<T | null>;
  count: (data: T) => number;
}

interface IntelligenceState {
  releaseDates: Source<ReleaseDates>;
  scores: Source<IntelligenceRow[]>;
}

declare global {
  // Survives `bun --hot` re-evaluation, which creates fresh module instances.
  var __ompWebModelIntelligence: IntelligenceState | undefined;
}

function getState(): IntelligenceState {
  if (!globalThis.__ompWebModelIntelligence) {
    globalThis.__ompWebModelIntelligence = {
      releaseDates: {
        label: "models.dev release dates",
        file: "model-release-dates.json",
        stored: undefined,
        loadedPath: null,
        inFlight: null,
        lastAttemptAt: 0,
        parse: parseReleaseDates,
        fetch: fetchReleaseDates,
        count: (dates) => Object.values(dates).reduce((sum, models) => sum + Object.keys(models).length, 0),
      },
      scores: {
        label: "Artificial Analysis scores",
        file: "model-intelligence.json",
        stored: undefined,
        loadedPath: null,
        inFlight: null,
        lastAttemptAt: 0,
        parse: parseIntelligenceStore,
        fetch: fetchIntelligenceRows,
        count: (rows) => rows.length,
      },
    };
  }
  return globalThis.__ompWebModelIntelligence;
}

function readStored<T>(source: Source<T>, path: string): Snapshot<T> | null {
  const stored = readJson(path);
  if (!isRecord(stored) || typeof stored.fetchedAt !== "number") return null;
  const data = source.parse(stored.data);
  return data ? { path, fetchedAt: stored.fetchedAt, data } : null;
}

/** What is stored right now (read from disk on first use); a refresh older than a day starts in the background. */
function current<T>(source: Source<T>): Snapshot<T> | null {
  const path = join(dataDir(), source.file);
  if (source.loadedPath !== path) {
    source.stored = readStored(source, path);
    source.loadedPath = path;
  }
  refreshInBackground(source);
  return source.stored ?? null;
}

function refreshInBackground<T>(source: Source<T>, force: boolean = false): void {
  const now = Date.now();
  if (!force && now - source.lastAttemptAt < RETRY_AFTER_MS) return;
  if (!force && source.stored && now - source.stored.fetchedAt < REFRESH_AFTER_MS) return;
  // Marked at once, so a second call cannot start the same refresh.
  source.lastAttemptAt = now;
  const path = join(dataDir(), source.file);
  const run: Promise<RefreshResult> = Promise.resolve()
    .then(() => source.fetch())
    .then((data): RefreshResult => {
      // A newer refresh (a new key) superseded this one while it ran.
      if (source.inFlight !== run || data === null) return { state: "skipped" };
      const fetchedAt = Date.now();
      writeJson(path, { fetchedAt, data });
      source.stored = { path, fetchedAt, data };
      source.loadedPath = path;
      return { state: "ok", count: source.count(data) };
    })
    .catch((error: unknown): RefreshResult => {
      if (source.inFlight !== run) return { state: "skipped" };
      // Only the module's own words or the error's name: a fetch failure can echo
      // the request, header value (the key) included.
      const reason = error instanceof SourceError ? error.message : error instanceof Error ? error.name : "unknown error";
      console.warn(`[omp-web] ${source.label} unavailable: ${reason}`);
      return error instanceof SourceError && error.rejected ? { state: "rejected" } : { state: "failed" };
    })
    .finally(() => {
      if (source.inFlight === run) source.inFlight = null;
    });
  source.inFlight = run;
}

/** Resolves true when `promise` is still running after `ms`. */
function waitAtMost(promise: Promise<unknown>, ms: number): Promise<boolean> {
  const { promise: result, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => resolve(true), ms);
  void promise.then(() => {
    clearTimeout(timer);
    resolve(false);
  });
  return result;
}

/** Starts a score fetch for the key in use and waits up to 8 s for its outcome. */
async function refreshScores(): Promise<IntelligenceRefresh> {
  const scores = getState().scores;
  refreshInBackground(scores, true);
  const run = scores.inFlight;
  if (!run) return { state: "failed" };
  if (await waitAtMost(run, SAVE_WAIT_MS)) return { state: "loading" };
  const result = await run;
  if (result.state === "ok") return { state: "ok", models: result.count };
  return result.state === "rejected" ? { state: "rejected" } : { state: "failed" };
}

/** Resolves once every refresh under way has finished (at once when none is). */
export async function settleModelIntelligence(): Promise<void> {
  const state = getState();
  await Promise.all([state.releaseDates.inFlight, state.scores.inFlight]);
}

const dateIndexes = new WeakMap<ReleaseDates, Map<string, { date: string; key: string }>>();

/**
 * The date for `provider`'s own id; else for the same id under any provider
 * (the earliest: the model's own release day). The id is matched bare: no
 * provider namespace, `[1m]`, `:thinking` or `@date` suffix.
 */
function lookupReleaseDate(dates: ReleaseDates, provider: string, id: string): string | undefined {
  const wanted = normalizeModelId(id);
  if (!wanted) return undefined;
  const own = dates[provider]?.[wanted];
  if (own) return own;
  let index = dateIndexes.get(dates);
  if (!index) {
    index = new Map();
    for (const models of Object.values(dates)) {
      for (const [modelId, date] of Object.entries(models)) {
        const key = releaseDateKey(date);
        if (!key) continue;
        const known = index.get(modelId);
        if (!known || key < known.key) index.set(modelId, { date, key });
      }
    }
    dateIndexes.set(dates, index);
  }
  return index.get(wanted)?.date;
}

/** Lower-case letters and digits only, so `GLM-5.3-Flash`, `glm-5.3-flash` and `glm-5-3` compare equal. */
function normalizeModelKey(text: string): string {
  return text.toLocaleLowerCase().replace(/[^a-z0-9]/g, "");
}

/** An Artificial Analysis display name without its trailing parenthetical, and that parenthetical: `GLM-5.4 (max)`. */
function splitEffortLabel(name: string): { base: string; label: string | null } {
  const match = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(name);
  return match ? { base: match[1].trim(), label: match[2].trim() } : { base: name.trim(), label: null };
}

/** The omp thinking level each effort word Artificial Analysis uses means, after normalizeEffortLabel. */
const EFFORT_LEVELS: Record<string, string> = {
  max: "max",
  xhigh: "xhigh",
  "extra high": "xhigh",
  high: "high",
  medium: "medium",
  low: "low",
  minimal: "minimal",
  none: "off",
  off: "off",
  "non reasoning": "off",
  "non thinking": "off",
};

function normalizeEffortLabel(label: string): string {
  return label.toLocaleLowerCase().replace(/[-_]/g, " ").replace(/\s+/g, " ").trim();
}

export interface IntelligenceModel {
  id: string;
  name: string;
  /** omp's ladder for the model: `["off"]` when it cannot think. */
  thinkingLevels?: string[];
  /** The level omp asks this model for when none is chosen. */
  defaultThinkingLevel?: string;
}

/**
 * The omp level a row's effort word means, and whether the word named that
 * effort. A word that is no effort ("Default Fallback", "thinking") and a row
 * without one stand for the level omp asks for by default; a model that
 * cannot think only has "off". A label can carry both, in either order:
 * "Low, Default Fallback" is the low effort.
 */
function levelForLabel(label: string | null, model: IntelligenceModel): { level: string; explicit: boolean } | null {
  if (label !== null) {
    for (const part of label.split(",")) {
      const normalized = normalizeEffortLabel(part);
      if (normalized in EFFORT_LEVELS) return { level: EFFORT_LEVELS[normalized], explicit: true };
    }
  }
  if (label === null && model.thinkingLevels?.length === 1 && model.thinkingLevels[0] === "off") return { level: "off", explicit: false };
  return model.defaultThinkingLevel ? { level: model.defaultThinkingLevel, explicit: false } : null;
}

type RowIndex = Map<string, IntelligenceRow[]>;

const rowIndexes = new WeakMap<IntelligenceRow[], RowIndex>();

function rowIndex(rows: IntelligenceRow[]): RowIndex {
  let index = rowIndexes.get(rows);
  if (!index) {
    index = new Map();
    for (const row of rows) {
      const base = normalizeModelKey(splitEffortLabel(row.name).base);
      if (!base) continue;
      const group = index.get(base);
      if (group) group.push(row);
      else index.set(base, [row]);
    }
    // "DeepSeek V4.1 Flash 1214" is a dated snapshot. The one whose slug has no date is the current model, which
    // providers list without a date.
    for (const group of [...index.values()]) {
      const dated = /^(.*\S)\s+\d{4}$/.exec(splitEffortLabel(group[0].name).base);
      if (!dated) continue;
      const current = normalizeModelKey(dated[1]);
      if (!index.has(current) && group.some((row) => normalizeModelKey(row.slug) === current)) index.set(current, group);
    }
    rowIndexes.set(rows, index);
  }
  return index;
}

/** The model id itself and what follows each namespace separator (`/` or `.`), without catalog suffixes. */
function idCandidates(id: string): string[] {
  const bare = stripModelIdSuffixes(id);
  const candidates = [bare];
  for (let position = 0; position < bare.length; position += 1) {
    if (bare[position] === "/" || bare[position] === ".") candidates.push(bare.slice(position + 1));
  }
  return candidates;
}

/**
 * The rows that name this model: its display name, or its id or the tail
 * after a provider namespace — `openai/gpt-5.6-sol`, the dotted
 * `global.anthropic.claude-opus-5-6` — with `[1m]`, `:thinking` and `@date`
 * suffixes ignored. A whole name is matched, so `acme/nemo3` is not o3 and
 * `hermes-4-llama-3.1-70b` is not Llama 3.1 70B.
 */
function rowsForModel(index: RowIndex, model: IntelligenceModel): IntelligenceRow[] {
  for (const candidate of [model.name, ...idCandidates(model.id)]) {
    const key = normalizeModelKey(candidate);
    if (!key) continue;
    const rows = index.get(key);
    if (rows) return rows;
  }
  return [];
}

/** Artificial Analysis's Intelligence Index per omp thinking level for one model; undefined when no row names it. */
export function matchIntelligenceRows(rows: IntelligenceRow[], model: IntelligenceModel): Record<string, number> | undefined {
  const byLevel: Record<string, number> = {};
  for (const row of rowsForModel(rowIndex(rows), model)) {
    const effort = levelForLabel(splitEffortLabel(row.name).label, model);
    // A level this model's ladder does not have is not offered, so it is not reported.
    if (!effort || (model.thinkingLevels && !model.thinkingLevels.includes(effort.level))) continue;
    // A row named for an effort beats one that only stands for the model's default.
    if (byLevel[effort.level] === undefined || effort.explicit) byLevel[effort.level] = row.score;
  }
  return Object.keys(byLevel).length > 0 ? byLevel : undefined;
}

function revisionParts(entry: ModelListEntry): number[] | null {
  return parseVersion(entry.revision) ?? parseVersion(entry.name) ?? parseVersion(entry.id);
}

interface DatedSibling {
  date: string;
  revision: number[];
}

/** `identity.class`/`identity.family`: models of one family (`glm/`, `claude/opus`); null without a known class. */
function lineageOf(entry: ModelListEntry): string | null {
  return entry.identity ? `${entry.identity.class}/${entry.identity.family ?? ""}` : null;
}

/** The earlier of two dates; a missing one (`undefined`) yields the other. */
function earlierDate(a: string, b: string | undefined): string {
  return b === undefined || a < b ? a : b;
}

/**
 * The date the order uses for each model (lib/model-order.ts). Only models of
 * a known lineage (`identity.class`, plus `family`) are touched:
 *
 * 1. A model without a models.dev date joins its dated siblings: the date of
 *    its nearest dated lower revision, or the newest date of the lineage when
 *    its revision is newer than every dated one. Same-date entries sort by
 *    revision, so it lands right above that sibling and a brand-new model is
 *    on top at once; one with no dated lower revision stays undated and sorts
 *    last.
 * 2. A lower revision never sorts above a higher one of the same lineage: a
 *    date later than the earliest date of any strictly higher revision is
 *    pulled down to that date (a listing date later than the model's release).
 *    Dates already earlier stay. Another family of the same class, or a model
 *    without a class, is left alone.
 */
function effectiveReleaseDates(entries: ModelListEntry[]): ModelListEntry[] {
  const datedByLineage = new Map<string, DatedSibling[]>();
  for (const entry of entries) {
    const date = entry.releaseDate;
    const lineage = date === undefined ? null : lineageOf(entry);
    const revision = date === undefined ? null : revisionParts(entry);
    if (date === undefined || lineage === null || revision === null) continue;
    const siblings = datedByLineage.get(lineage);
    if (siblings) siblings.push({ date, revision });
    else datedByLineage.set(lineage, [{ date, revision }]);
  }
  const inherited = entries.map((entry) => {
    if (entry.releaseDate !== undefined) return entry;
    const lineage = lineageOf(entry);
    const revision = revisionParts(entry);
    if (lineage === null || revision === null) return entry;
    const siblings = datedByLineage.get(lineage);
    if (!siblings) return entry;
    let newerThanAll = true;
    let newest = siblings[0].date;
    let lower: DatedSibling | null = null;
    for (const sibling of siblings) {
      if (sibling.date > newest) newest = sibling.date;
      const order = compareVersions(revision, sibling.revision);
      if (order <= 0) newerThanAll = false;
      if (order >= 0 && (!lower || compareVersions(sibling.revision, lower.revision) > 0)) lower = sibling;
    }
    if (newerThanAll) return { ...entry, releaseDate: newest };
    return lower ? { ...entry, releaseDate: lower.date } : entry;
  });

  interface Member {
    index: number;
    revision: number[];
    date: string | undefined;
  }
  const byLineage = new Map<string, Member[]>();
  inherited.forEach((entry, index) => {
    const lineage = lineageOf(entry);
    const revision = lineage === null ? null : revisionParts(entry);
    if (lineage === null || revision === null) return;
    const member: Member = { index, revision, date: entry.releaseDate };
    const members = byLineage.get(lineage);
    if (members) members.push(member);
    else byLineage.set(lineage, [member]);
  });
  const result = [...inherited];
  for (const members of byLineage.values()) {
    members.sort((a, b) => compareVersions(b.revision, a.revision));
    // The earliest date among revisions strictly higher than the current group.
    let cap: string | undefined;
    for (let start = 0; start < members.length;) {
      let end = start;
      while (end < members.length && compareVersions(members[end].revision, members[start].revision) === 0) end += 1;
      for (let position = start; position < end; position += 1) {
        const member = members[position];
        if (member.date === undefined) continue;
        const date = earlierDate(member.date, cap);
        if (date !== member.date) {
          member.date = date;
          result[member.index] = { ...result[member.index], releaseDate: date };
        }
      }
      for (let position = start; position < end; position += 1) {
        const date = members[position].date;
        if (date !== undefined) cap = earlierDate(date, cap);
      }
      start = end;
    }
  }
  return result;
}

/**
 * The model list with what the two sources know, in the shared order
 * (lib/model-order.ts). Reads what is stored right now; a refresh that is due
 * runs in the background and shows in the next answer.
 */
export function withModelIntelligence(data: ModelsData): ModelsData {
  const state = getState();
  const dates = current(state.releaseDates)?.data ?? null;
  const rows = current(state.scores)?.data ?? null;
  const entries: ModelListEntry[] = data.modelList.map((entry) => ({
    ...entry,
    releaseDate: dates ? lookupReleaseDate(dates, entry.provider, entry.id) : undefined,
    intelligenceByLevel: rows ? matchIntelligenceRows(rows, entry) : undefined,
  }));
  return { ...data, modelList: sortModelEntries(effectiveReleaseDates(entries)) };
}
