// The saved-copy check of a chat, shared by the server (`session-ops`) and the browser (`session-cache`): the text
// both sides hash and the `?saved=` parameter that carries the browser's hashes. No Node or browser APIs here; the
// server hashes with node:crypto, the browser with crypto.subtle, both over the UTF-8 of these texts.

export interface SavedCheck {
  /** How many rows of the context the copy holds. */
  count: number;
  /** Lowercase hex SHA-256 of the first `count` rows. */
  rows: string;
  /** Lowercase hex SHA-256 of the tree. */
  tree: string;
}

/** The rows text: the first `count` entry ids and messages, exactly as the answer serializes them (a field that is
 * `undefined` is not serialized, so it is not hashed either). */
export function savedRowsText(entryIds: readonly string[], messages: readonly unknown[], count: number): string {
  return JSON.stringify([entryIds.slice(0, count), messages.slice(0, count)])!;
}

/** The tree text: the tree as the answer serializes it. */
export function savedTreeText(tree: unknown): string {
  return JSON.stringify(tree)!;
}

/** `?saved=<count>.<rows hash>.<tree hash>`. */
export function formatSavedParam(check: SavedCheck): string {
  return `${check.count}.${check.rows}.${check.tree}`;
}

const SAVED_PARAM = /^([1-9]\d{0,8})\.([0-9a-f]{64})\.([0-9a-f]{64})$/;

/** The check a `?saved=` value names; null for anything else, which the server then answers whole. */
export function parseSavedParam(raw: string | null | undefined): SavedCheck | null {
  const match = raw == null ? null : SAVED_PARAM.exec(raw);
  return match ? { count: Number(match[1]), rows: match[2], tree: match[3] } : null;
}
