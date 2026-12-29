// ============================================================================
// Session categories — pure helpers shared by the server registry
// (lib/session-category-registry.ts) and the browser.
//
// A category is a user-made mark (Productive, Side, Research by default) that a
// session can carry, shown as a letter badge beside its name. The user's list of
// categories is ordered; assignments are by omp session id, like pins.
// ============================================================================

/** The palette; app/globals.css gives each name its hue. */
export const CATEGORY_COLORS = ["green", "amber", "blue", "purple", "red", "pink", "teal", "gray"] as const;
export type CategoryColor = (typeof CATEGORY_COLORS)[number];

export interface SessionCategory {
  id: string;
  name: string;
  /** One or two characters, or one emoji: what the badge shows. */
  letter: string;
  /** A CATEGORY_COLORS name; an unknown one (another version's) renders neutral. */
  color: string;
}

/** One edit of the category list. Each applies to whatever list the server
 *  holds, so a device with an older list never undoes another's edits. */
export type CategoryChange =
  | { op: "add"; category: SessionCategory }
  | { op: "update"; id: string; name?: string; letter?: string; color?: string }
  | { op: "move"; id: string; delta: -1 | 1 }
  | { op: "delete"; id: string };

export interface SessionCategories {
  /** In the user's order. */
  categories: readonly SessionCategory[];
  /** Category id by session id. A session without one is absent. */
  sessions: Readonly<Record<string, string>>;
}

export const MAX_SESSION_CATEGORIES = 12;
export const MAX_CATEGORY_NAME = 24;
/** The filter's "No category" choice; never a category's id. */
export const UNCATEGORIZED = "none";

export const DEFAULT_SESSION_CATEGORIES: readonly SessionCategory[] = [
  { id: "productive", name: "Productive", letter: "P", color: "green" },
  { id: "side", name: "Side", letter: "S", color: "amber" },
  { id: "research", name: "Research", letter: "R", color: "blue" },
];

export const NO_SESSION_CATEGORIES: SessionCategories = { categories: [], sessions: {} };

const graphemes = new Intl.Segmenter();
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

export function isCategoryName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_CATEGORY_NAME && name === name.trim();
}

/** One or two characters as a reader counts them, or a single emoji. */
export function isCategoryLetter(letter: string): boolean {
  // The length bound also stops a stack of combining marks passing as one character.
  if (!letter || letter.length > 16 || /\s/.test(letter)) return false;
  const count = [...graphemes.segment(letter)].length;
  return count === 1 || (count === 2 && !EMOJI.test(letter));
}

function parseCategory(value: unknown): SessionCategory | null {
  if (!value || typeof value !== "object") return null;
  const { id, name, letter, color } = value as Partial<Record<keyof SessionCategory, unknown>>;
  if (typeof id !== "string" || !id || id.length > 64 || id === UNCATEGORIZED) return null;
  if (typeof name !== "string" || !isCategoryName(name)) return null;
  if (typeof letter !== "string" || !isCategoryLetter(letter)) return null;
  if (typeof color !== "string" || !color || color.length > 32) return null;
  // Fields this version does not know are kept, so saving never drops them.
  return { ...value, id, name, letter, color };
}

const inPalette = (color: unknown): boolean => CATEGORY_COLORS.includes(color as CategoryColor);

/** A request's edit, or null. New values must be valid and from the palette. */
export function parseCategoryChange(value: unknown): CategoryChange | null {
  if (!value || typeof value !== "object") return null;
  const { op, id, category, name, letter, color, delta } = value as Record<string, unknown>;
  if (op === "add") {
    const added = parseCategory(category);
    return added && inPalette(added.color) ? { op, category: { id: added.id, name: added.name, letter: added.letter, color: added.color } } : null;
  }
  if (typeof id !== "string" || !id) return null;
  if (op === "delete") return { op, id };
  if (op === "move") return delta === -1 || delta === 1 ? { op, id, delta } : null;
  if (op !== "update") return null;
  if (name !== undefined && (typeof name !== "string" || !isCategoryName(name))) return null;
  if (letter !== undefined && (typeof letter !== "string" || !isCategoryLetter(letter))) return null;
  if (color !== undefined && (typeof color !== "string" || !inPalette(color))) return null;
  return { op, id, ...(name !== undefined ? { name } : {}), ...(letter !== undefined ? { letter } : {}), ...(color !== undefined ? { color } : {}) };
}

/** A whole category list: null unless every entry is valid, ids are unique and
 *  there are at most MAX_SESSION_CATEGORIES. */
export function parseCategoryList(value: unknown): SessionCategory[] | null {
  if (!Array.isArray(value) || value.length > MAX_SESSION_CATEGORIES) return null;
  const list: SessionCategory[] = [];
  for (const item of value) {
    const category = parseCategory(item);
    if (!category || list.some((other) => other.id === category.id)) return null;
    list.push(category);
  }
  return list;
}

/** Assignments to a category in `categories`; anything else is dropped. */
export function parseCategoryAssignments(value: unknown, categories: readonly SessionCategory[]): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const known = new Set(categories.map((category) => category.id));
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => entry[0].trim() !== "" && typeof entry[1] === "string" && known.has(entry[1])),
  );
}

/** Parse the category file. Invalid entries are dropped; input without a
 *  category list (corrupt or foreign) yields the default categories. */
export function parseSessionCategories(raw: string): SessionCategories {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const { categories, sessions } = (parsed && typeof parsed === "object" ? parsed : {}) as { categories?: unknown; sessions?: unknown };
  if (!Array.isArray(categories)) return { categories: DEFAULT_SESSION_CATEGORIES, sessions: {} };
  const list: SessionCategory[] = [];
  for (const item of categories) {
    const category = parseCategory(item);
    if (category && list.length < MAX_SESSION_CATEGORIES && !list.some((other) => other.id === category.id)) list.push(category);
  }
  return { categories: list, sessions: parseCategoryAssignments(sessions, list) };
}

/** The category a session carries, if any. */
export function sessionCategory(data: SessionCategories, sessionId: string): SessionCategory | undefined {
  if (!Object.hasOwn(data.sessions, sessionId)) return undefined;
  const id = data.sessions[sessionId];
  return data.categories.find((category) => category.id === id);
}

/** Assign one session a category, or clear it (null, or a category that does not
 *  exist). Returns the same object when nothing changes, so callers can skip a write. */
export function withSessionCategory(data: SessionCategories, sessionId: string, categoryId: string | null): SessionCategories {
  const next = data.categories.some((category) => category.id === categoryId) ? categoryId : null;
  if (next === null) return withSessionCategoriesForgotten(data, [sessionId]);
  if (data.sessions[sessionId] === next) return data;
  return { ...data, sessions: { ...data.sessions, [sessionId]: next } };
}

/** Drop the assignments of sessions that are gone. */
export function withSessionCategoriesForgotten(data: SessionCategories, ids: Iterable<string>): SessionCategories {
  const gone = [...ids].filter((id) => Object.hasOwn(data.sessions, id));
  if (gone.length === 0) return data;
  const sessions = { ...data.sessions };
  for (const id of gone) delete sessions[id];
  return { ...data, sessions };
}

/** A conversation omp moved to a new session id keeps its category; one the new
 *  id already has wins. Returns the same object when nothing changes. */
export function withSessionCategoryMoved(data: SessionCategories, from: string, to: string): SessionCategories {
  if (from === to || !Object.hasOwn(data.sessions, from)) return data;
  const { [from]: moved, ...sessions } = data.sessions;
  return { ...data, sessions: Object.hasOwn(sessions, to) ? sessions : { ...sessions, [to]: moved } };
}

/** Apply one edit; a deleted category is cleared from its sessions. Returns the
 *  same object when nothing changes, and null when the edit cannot apply: the
 *  category is gone, or the list is full. */
export function withCategoryChange(data: SessionCategories, change: CategoryChange): SessionCategories | null {
  const { categories } = data;
  if (change.op === "add") {
    if (categories.some((category) => category.id === change.category.id)) return data;
    return categories.length < MAX_SESSION_CATEGORIES ? { ...data, categories: [...categories, change.category] } : null;
  }
  const index = categories.findIndex((category) => category.id === change.id);
  if (change.op === "delete") {
    if (index === -1) return data;
    const rest = categories.filter((category) => category.id !== change.id);
    return { categories: rest, sessions: parseCategoryAssignments(data.sessions, rest) };
  }
  if (index === -1) return null;
  const next = [...categories];
  if (change.op === "move") {
    const to = index + change.delta;
    if (to < 0 || to >= next.length) return data;
    [next[index], next[to]] = [next[to], next[index]];
  } else {
    const { name, letter, color } = change;
    next[index] = { ...next[index], ...(name !== undefined && { name }), ...(letter !== undefined && { letter }), ...(color !== undefined && { color }) };
  }
  return { ...data, categories: next };
}

/** The chosen filter entries that still mean something (categories and "No
 *  category"), or null when the list is not filtered by category. */
export function activeCategoryFilter(chosen: readonly string[], categories: readonly SessionCategory[]): ReadonlySet<string> | null {
  const active = new Set(chosen.filter((id) => id === UNCATEGORIZED || categories.some((category) => category.id === id)));
  return active.size > 0 ? active : null;
}

/** The sessions in one of the chosen categories. `keepId` (the open session)
 *  stays listed whatever its category, so it never vanishes under the user. */
export function filterByCategory<T extends { id: string }>(
  sessions: readonly T[],
  data: SessionCategories,
  active: ReadonlySet<string>,
  keepId: string | null,
): T[] {
  return sessions.filter((session) => session.id === keepId || active.has(sessionCategory(data, session.id)?.id ?? UNCATEGORIZED));
}
