/** The session lock as server and browser exchange it (docs/specs/2027-01-01-session-lock-design.md). Pure. */

/** 423 answers of a locked browser carry this code: the session or folder exists, but not for this browser now. */
export const SESSION_LOCKED_CODE = "session_locked";

export const LOCK_PIN_PATTERN = /^\d{4,12}$/;

/** Settings → "Lock after", in minutes; null is never. */
export const AUTO_LOCK_CHOICES: readonly (number | null)[] = [5, 10, 15, 30, 60, 120, 240, null];
export const DEFAULT_AUTO_LOCK_MINUTES = 30;

/** The part of the lock state lists are filtered by. `/api/sessions` and `/api/projects` carry it as `lock`. */
export interface LockSummary {
  /** A PIN is set. Without one nothing is hidden. */
  configured: boolean;
  /** This browser sees protected sessions. True without a PIN. */
  unlocked: boolean;
  /** Minutes without use until this browser locks; null is never. */
  autoLockMinutes: number | null;
  /** Every protected session id known, those of protected workspaces included. Sent while locked too: a browser needs
   *  them to hide tabs and to delete stored copies. Sorted. */
  ids: string[];
  /** Ids with a mark of their own. Empty while locked. Sorted. */
  sessions: string[];
  /** Keys of protected workspaces (lib/workspace-mark.ts). Empty while locked. Sorted. */
  workspaces: string[];
}

/** `GET` and every `POST /api/lock` answer; the `running` channel sends it as a `lock` frame. */
export interface LockStatus extends LockSummary {
  /** Until this browser locks without further use; null while locked, without a PIN, or with no auto-lock. */
  remainingMs: number | null;
  /** Protected sessions working now, and how many of them wait for an answer. */
  working: number;
  waiting: number;
}

export type LockFrame = { type: "lock" } & LockStatus;

export type LockRequest =
  | { op: "setup"; pin: string }
  | { op: "unlock"; pin: string }
  | { op: "lock" }
  | { op: "touch" }
  | { op: "change-pin"; pin: string; next: string }
  | { op: "auto-lock"; minutes: number | null }
  | { op: "protect"; sessionId: string; on: boolean }
  /** `workspaces`: every key of the workspace (`workspaceMarkKeys`); `on` marks the first, off clears all. */
  | { op: "protect"; workspaces: string[]; on: boolean };

/**
 * Error codes of `POST /api/lock`, beside `session_locked`:
 * - `invalid_pin` (400): not 4 to 12 digits
 * - `wrong_pin` (403)
 * - `pin_wait` (429, `retryAfterMs`): too many wrong PINs; this one was not checked
 * - `pin_exists` (409): `setup` with a PIN already set
 * - `no_pin` (409): an op that needs a PIN
 */
export type LockErrorCode = "invalid_pin" | "wrong_pin" | "pin_wait" | "pin_exists" | "no_pin" | "invalid_request" | typeof SESSION_LOCKED_CODE;
