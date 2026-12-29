/**
 * Order and search ranking of model lists, shared by `/api/models` (server)
 * and the composer's model picker (client). Pure: no I/O, no React.
 *
 * Order: models.dev release date, newest first; on the same date the revision
 * number (`identity.revision`, else the version in the name or id), highest
 * first; entries without either last; ties by name. Each entry is reduced to
 * one key before comparing, so the order is transitive whatever the input.
 * One comparator, so every list users choose a model from shows the same
 * order.
 */

/** What the order depends on. `ModelListEntry` (`lib/models-cache.ts`) and the composer's `ModelOption` carry it. */
export interface ModelOrderFields {
  name: string;
  provider: string;
  /** models.dev `release_date`: `YYYY-MM-DD`, sometimes only `YYYY-MM`. */
  releaseDate?: string;
  /** omp `identity.revision` (`major.minor.patch`). */
  revision?: string;
}

export interface ModelOrderEntry extends ModelOrderFields {
  id: string;
}

const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const entryId = (entry: ModelOrderFields): string => ("id" in entry && typeof entry.id === "string" ? entry.id : entry.name);

/** `YYYY-MM-DD` (a `YYYY-MM` date counts as the first of its month), or null when missing or malformed. */
export function releaseDateKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const month = Number(match[2]);
  const day = Number(match[3] ?? "01");
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${match[1]}-${match[2]}-${match[3] ?? "01"}`;
}

/**
 * A model id without its catalog suffixes: `claude-opus-5-6[1m]:thinking@20251101`
 * → `claude-opus-5-6`. The provider namespace stays.
 */
export function stripModelIdSuffixes(id: string): string {
  let current = id;
  for (;;) {
    const next = current
      .replace(/@[^@:/[\]]+$/, "")
      .replace(/:[^@:/[\]]+$/, "")
      .replace(/\[\d+m\]$/i, "");
    if (next === current) return current;
    current = next;
  }
}

/**
 * The id that names the model in models.dev and Artificial Analysis: no
 * provider namespace (`openrouter/anthropic/...`) and no catalog suffixes.
 */
export function normalizeModelId(id: string): string {
  const bare = stripModelIdSuffixes(id);
  return bare.slice(bare.lastIndexOf("/") + 1);
}

/**
 * The version a name or id spells, as number parts: `5.3.0` → [5, 3, 0].
 * Dates are not versions (`gpt-5-2025-08-07` is version 5). A dotted version
 * wins (`GLM-5.3-Flash`, `claude 3.7 sonnet`); else two one- or two-digit
 * numbers joined by a dash (`claude-opus-4-5`, `claude-opus-5-6[1m]`, while
 * `gpt-5-2000` keeps [5]); else the first number that stands alone after a
 * separator or a letter run (`Opus 5`, `GLM-4-32B`, `o3-mini`). Null when
 * there is none.
 */
export function parseVersion(text: string | undefined): number[] | null {
  if (!text) return null;
  const versions = text.replace(/\d{4}-\d{2}-\d{2}/g, " ");
  const dotted = /\d+(?:\.\d+)+/.exec(versions);
  if (dotted) return dotted[0].split(".").map(Number);
  const dashed = /-(\d{1,2})-(\d{1,2})(?![a-z0-9])/i.exec(versions);
  if (dashed) return [Number(dashed[1]), Number(dashed[2])];
  const single = /(?:^|[^a-z0-9])[a-z]*(\d+)(?![a-z0-9.])/i.exec(versions);
  return single ? [Number(single[1])] : null;
}

/** Version parts compared number by number, missing parts as 0: [5, 3] equals [5, 3, 0]. */
export function compareVersions(a: number[], b: number[]): number {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

/** `YYYYMMDD` as a number, 0 when there is no date. */
function dateNumber(value: unknown): number {
  const key = releaseDateKey(value);
  return key ? Number(key.replace(/-/g, "")) : 0;
}

/** Four version parts as one number (`5.3.0` → 5_003_000_000); -1 when there is no version. */
function versionNumber(parts: number[] | null): number {
  if (!parts) return -1;
  let value = 0;
  for (let index = 0; index < 4; index += 1) {
    const part = Math.min(Math.max(parts[index] ?? 0, 0), 999);
    value = value * 1000 + part;
  }
  return value;
}

/**
 * The whole order as one fixed-width numeric string per entry: the release
 * date's digits above the revision's, so comparing two entries is a single
 * comparison and the order is transitive by construction. Bigger sorts first;
 * no date or no version counts 0.
 */
export type ModelOrderKey = string;

export function modelOrderKey(entry: ModelOrderFields, key: string = entryId(entry)): ModelOrderKey {
  const revision = versionNumber(parseVersion(entry.revision) ?? parseVersion(entry.name) ?? parseVersion(key));
  return `${String(dateNumber(entry.releaseDate)).padStart(8, "0")}${String(revision + 1).padStart(13, "0")}`;
}

export interface CompareModelEntriesOptions<T extends ModelOrderFields = ModelOrderEntry> {
  /** Locale-aware tie-breaks; the default collator is numeric and case-insensitive. */
  collator?: Intl.Collator;
  /** Ties (the same model behind two providers) put this provider first. */
  currentProvider?: string | null;
  /** The entry's model id: `id`, or whatever an entry that names it differently calls it. */
  keyOf?: (entry: T) => string;
}

function compareKeyed<T extends ModelOrderFields>(
  a: T,
  keyA: ModelOrderKey,
  b: T,
  keyB: ModelOrderKey,
  options: CompareModelEntriesOptions<T>,
): number {
  if (keyA !== keyB) return keyA > keyB ? -1 : 1;
  const collator = options.collator ?? nameCollator;
  const keyOf = options.keyOf ?? entryId;
  const byName = collator.compare(a.name || keyOf(a), b.name || keyOf(b));
  if (byName !== 0) return byName;
  if (options.currentProvider) {
    const currentA = a.provider === options.currentProvider;
    const currentB = b.provider === options.currentProvider;
    if (currentA !== currentB) return currentA ? -1 : 1;
  }
  return collator.compare(a.provider, b.provider) || collator.compare(keyOf(a), keyOf(b));
}

/** Newest first; see the module comment. */
export function compareModelEntries<T extends ModelOrderFields>(
  a: T,
  b: T,
  options: CompareModelEntriesOptions<T> = {},
): number {
  const keyOf = options.keyOf ?? entryId;
  return compareKeyed(a, modelOrderKey(a, keyOf(a)), b, modelOrderKey(b, keyOf(b)), options);
}

/** `entries` in the shared order; each entry's key is computed once. */
export function sortModelEntries<T extends ModelOrderFields>(
  entries: readonly T[],
  options: CompareModelEntriesOptions<T> = {},
): T[] {
  const keyOf = options.keyOf ?? entryId;
  return entries
    .map((entry) => ({ entry, key: modelOrderKey(entry, keyOf(entry)) }))
    .sort((a, b) => compareKeyed(a.entry, a.key, b.entry, b.key, options))
    .map(({ entry }) => entry);
}

/**
 * Where a lower-cased search text matches an entry: 0 in its name or id,
 * 1 only in its provider's name, null nowhere. Name and id matches rank
 * above provider-only matches.
 */
export function modelMatchTier<T extends ModelOrderFields>(
  entry: T,
  normalizedQuery: string,
  locale: string,
  keyOf: (entry: T) => string = entryId,
): 0 | 1 | null {
  if (entry.name.toLocaleLowerCase(locale).includes(normalizedQuery)
    || keyOf(entry).toLocaleLowerCase(locale).includes(normalizedQuery)) return 0;
  return entry.provider.toLocaleLowerCase(locale).includes(normalizedQuery) ? 1 : null;
}
