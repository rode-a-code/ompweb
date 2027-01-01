import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAgentDir } from "./omp/paths";
import { DEFAULT_AUTO_LOCK_MINUTES, LOCK_PIN_PATTERN, type LockErrorCode } from "./session-lock-types";
import { hashPassword, isPasswordHash, verifyPassword } from "./web-password-hash";

// The session lock state on disk: <agent dir>/omp-web/session-lock.json (mode
// 0600), shared by every browser and every omp-web instance on the agent dir
// (the `ompweb reset-pin` command edits the same file under the same lock).
// Marks are read fresh when the file's mtime or size changes; a damaged file
// keeps the last readable copy and is never overwritten. Unlocked owners live
// only in memory, so a restart locks every browser again.

const LOCK_FILE_VERSION = 1;
const MAX_WRONG_PINS_BEFORE_WAIT = 5;
const FIRST_WAIT_MS = 30_000;
const MAX_WAIT_MS = 60 * 60_000;
const AUTO_LOCK_MINUTE_MS = 60_000;

export class LockError extends Error {
  readonly code: LockErrorCode;
  readonly status: number;
  readonly retryAfterMs?: number;
  constructor(code: LockErrorCode, status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.name = "LockError";
    this.code = code;
    this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

function statusFor(code: LockErrorCode): number {
  switch (code) {
    case "wrong_pin": return 403;
    case "pin_wait": return 429;
    case "pin_exists":
    case "no_pin": return 409;
    case "session_locked": return 423;
    case "invalid_pin":
    case "invalid_request": return 400;
  }
}

function lockError(code: LockErrorCode, message: string, retryAfterMs?: number): LockError {
  return new LockError(code, statusFor(code), message, retryAfterMs);
}

type LockMarks = { sessions: ReadonlySet<string>; workspaces: ReadonlySet<string> };

interface LockData {
  pinHash: string | null;
  autoLockMinutes: number | null;
  sessions: ReadonlySet<string>;
  workspaces: ReadonlySet<string>;
  marks: LockMarks;
  /** Unknown top-level fields of the file, written back on save. */
  extra: Record<string, unknown> | null;
}

interface LockChange {
  locked: string[] | "all" | null;
}

type LockListener = (change: LockChange) => void;

interface LockMemory {
  path: string;
  initialized: boolean;
  /** mtime, size and inode of the file the cached data was read from; null when the file was missing. */
  signature: string | null;
  damagedSignature: string | null;
  data: LockData;
  /** Owner token → last explicit use, ms epoch. */
  owners: Map<string, number>;
  attempts: { count: number; waitUntil: number };
  timer: NodeJS.Timeout | undefined;
}

declare global {
  var __ompSessionLockMemory: LockMemory | undefined;
  var __ompSessionLockListeners: Set<LockListener> | undefined;
}

const EMPTY_MARKS: LockMarks = { sessions: new Set<string>(), workspaces: new Set<string>() };

function emptyData(variant: "nothing" | "file"): LockData {
  const sessions = new Set<string>();
  const workspaces = new Set<string>();
  return {
    pinHash: null,
    autoLockMinutes: DEFAULT_AUTO_LOCK_MINUTES,
    sessions,
    workspaces,
    marks: variant === "nothing" ? EMPTY_MARKS : { sessions, workspaces },
    extra: null,
  };
}

function lockPath(): string {
  return resolve(getAgentDir(), "omp-web", "session-lock.json");
}

function lockFilePath(): string {
  return resolve(getAgentDir(), "omp-web", "session-lock.lock.sqlite");
}

function signatureOf(path: string): string | null {
  try {
    const stat = statSync(path);
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function parseLockData(raw: string): LockData {
  let file: unknown;
  try {
    file = JSON.parse(raw);
  } catch (error) {
    throw new Error(`not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!file || typeof file !== "object" || Array.isArray(file)) throw new Error("not a JSON object");
  const record = file as Record<string, unknown>;
  if (record.version !== LOCK_FILE_VERSION) throw new Error(`unsupported version ${String(record.version)}`);
  let pinHash: string | null = null;
  if (record.pinHash !== undefined && record.pinHash !== null && record.pinHash !== "") {
    if (typeof record.pinHash !== "string" || !isPasswordHash(record.pinHash)) throw new Error("invalid PIN hash");
    pinHash = record.pinHash;
  }
  let autoLockMinutes: number | null;
  if (record.autoLockMinutes === undefined) autoLockMinutes = DEFAULT_AUTO_LOCK_MINUTES;
  else if (record.autoLockMinutes === null) autoLockMinutes = null;
  else if (typeof record.autoLockMinutes === "number" && Number.isFinite(record.autoLockMinutes) && record.autoLockMinutes > 0) autoLockMinutes = record.autoLockMinutes;
  else throw new Error("invalid autoLockMinutes");
  const parseStrings = (value: unknown, field: string): Set<string> => {
    if (value === undefined) return new Set();
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.length === 0)) throw new Error(`invalid ${field}`);
    return new Set(value);
  };
  const sessions = parseStrings(record.sessions, "sessions");
  const workspaces = parseStrings(record.workspaces, "workspaces");
  return {
    pinHash,
    autoLockMinutes,
    sessions,
    workspaces,
    marks: { sessions, workspaces },
    extra: record,
  };
}

function serializeLockData(data: LockData): string {
  const extra = { ...(data.extra ?? {}) };
  return `${JSON.stringify({
    version: LOCK_FILE_VERSION,
    ...extra,
    pinHash: data.pinHash,
    autoLockMinutes: data.autoLockMinutes,
    sessions: [...data.sessions].sort(),
    workspaces: [...data.workspaces].sort(),
  }, null, 2)}\n`;
}

function withData(base: LockData, patch: Partial<Pick<LockData, "pinHash" | "autoLockMinutes" | "sessions" | "workspaces">>): LockData {
  const sessions = patch.sessions ?? base.sessions;
  const workspaces = patch.workspaces ?? base.workspaces;
  if (sessions === base.sessions && workspaces === base.workspaces && patch.pinHash === undefined && patch.autoLockMinutes === undefined) return base;
  return {
    pinHash: patch.pinHash !== undefined ? patch.pinHash : base.pinHash,
    autoLockMinutes: patch.autoLockMinutes !== undefined ? patch.autoLockMinutes : base.autoLockMinutes,
    sessions,
    workspaces,
    marks: sessions === base.sessions && workspaces === base.workspaces ? base.marks : { sessions, workspaces },
    extra: base.extra,
  };
}

function sameSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

function memory(): LockMemory {
  const path = lockPath();
  if (!globalThis.__ompSessionLockMemory || globalThis.__ompSessionLockMemory.path !== path) {
    const previous = globalThis.__ompSessionLockMemory;
    clearTimeout(previous?.timer);
    globalThis.__ompSessionLockMemory = {
      path,
      initialized: false,
      signature: null,
      damagedSignature: null,
      data: emptyData("nothing"),
      owners: new Map(),
      attempts: { count: 0, waitUntil: 0 },
      timer: undefined,
    };
  }
  return globalThis.__ompSessionLockMemory;
}

function listeners(): Set<LockListener> {
  return (globalThis.__ompSessionLockListeners ??= new Set());
}

function notify(change: LockChange): void {
  for (const listener of [...listeners()]) {
    try {
      listener(change);
    } catch (error) {
      console.error(`[omp-web] a session-lock listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Adopt a modified lock file, locking tracked owners when the PIN hash changed. Called by reads only. */
function adoptReadData(mem: LockMemory, next: LockData): void {
  const previous = mem.data;
  const firstRead = !mem.initialized;
  mem.data = next;
  mem.initialized = true;
  const pinChanged = next.pinHash !== previous.pinHash;
  if (pinChanged) {
    mem.owners.clear();
    resetAttempts();
    clearTimeout(mem.timer);
    mem.timer = undefined;
    if (!firstRead) notify({ locked: next.pinHash !== null ? "all" : null });
    return;
  }
  if (!firstRead && (!sameSet(next.sessions, previous.sessions) || !sameSet(next.workspaces, previous.workspaces))) {
    notify({ locked: null });
  }
}

function logDamaged(mem: LockMemory, signature: string, error: unknown): void {
  if (mem.damagedSignature === signature) return;
  mem.damagedSignature = signature;
  const reason = error instanceof Error ? error.message : String(error);
  console.warn(`[omp-web] The session lock file (${mem.path}) could not be read; ${mem.initialized && mem.data ? "keeping the last readable copy" : "the lock stays off"}: ${reason}`);
}

/** Bring the cached state up to date with the file, then return it. */
function sync(): LockData {
  const mem = memory();
  let signature: string | null;
  try {
    signature = signatureOf(mem.path);
  } catch (error) {
    logDamaged(mem, "stat-error", error);
    return mem.data;
  }
  if (mem.initialized && signature === mem.signature) return mem.data;
  if (signature === null) {
    const previous = mem.data;
    const firstRead = !mem.initialized;
    mem.signature = null;
    mem.damagedSignature = null;
    mem.initialized = true;
    if (previous.pinHash !== null || previous.sessions.size > 0 || previous.workspaces.size > 0 || previous.extra !== null) {
      mem.data = emptyData("nothing");
      mem.owners.clear();
      clearTimeout(mem.timer);
      mem.timer = undefined;
      if (!firstRead && previous.pinHash !== null) notify({ locked: null });
    }
    return mem.data;
  }
  let raw: string;
  try {
    raw = readFileSync(mem.path, "utf8");
  } catch (error) {
    // Do not remember a failed read as the file's state: retry on the next call.
    logDamaged(mem, signature, error);
    return mem.data;
  }
  let next: LockData;
  try {
    next = parseLockData(raw);
  } catch (error) {
    mem.signature = signature;
    mem.initialized = true;
    logDamaged(mem, signature, error);
    return mem.data;
  }
  mem.signature = signature;
  mem.damagedSignature = null;
  adoptReadData(mem, next);
  return mem.data;
}

/** Run `change` under the cross-process lock on a freshly read file. A damaged or unreadable file throws instead of
 * being overwritten; `change` returns the next data only when it changed something. */
function updateLock(change: (current: LockData) => LockData | null): { data: LockData; saved: boolean } {
  sync();
  const path = lockPath();
  const mem = memory();
  mkdirSync(dirname(path), { recursive: true });
  const lockFile = lockFilePath();
  closeSync(openSync(lockFile, "a", 0o600));
  chmodSync(lockFile, 0o600);
  const lock = new DatabaseSync(lockFile);
  try {
    lock.exec("PRAGMA busy_timeout = 5000");
    lock.exec("BEGIN IMMEDIATE");
    let current: LockData;
    try {
      const raw = readFileSync(path, "utf8");
      current = parseLockData(raw);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") current = emptyData("file");
      else throw error;
    }
    const next = change(current);
    let saved = false;
    let data = current;
    if (next && (next.pinHash !== current.pinHash || next.autoLockMinutes !== current.autoLockMinutes
      || !sameSet(next.sessions, current.sessions) || !sameSet(next.workspaces, current.workspaces))) {
      const temp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 0xffffff).toString(16)}`;
      mkdirSync(dirname(path), { recursive: true });
      try {
        writeFileSync(temp, serializeLockData(next), { encoding: "utf8", mode: 0o600 });
        chmodSync(temp, 0o600);
        renameSync(temp, path);
      } finally {
        try {
          if (existsSync(temp)) rmSync(temp);
        } catch {
          // ignore cleanup failures
        }
      }
      saved = true;
      data = next;
      mem.path = path;
      mem.initialized = true;
      mem.damagedSignature = null;
      mem.signature = signatureOf(path);
      mem.data = data;
    }
    lock.exec("COMMIT");
    return { data, saved };
  } catch (error) {
    if (lock.isTransaction) lock.exec("ROLLBACK");
    throw error;
  } finally {
    lock.close();
  }
}

function scheduleTimer(): void {
  const mem = memory();
  if (mem.timer) {
    clearTimeout(mem.timer);
    mem.timer = undefined;
  }
  const minutes = mem.data.autoLockMinutes;
  if (minutes === null || mem.owners.size === 0) return;
  const ms = minutes * AUTO_LOCK_MINUTE_MS;
  const now = Date.now();
  let earliest = Infinity;
  for (const lastUse of mem.owners.values()) earliest = Math.min(earliest, lastUse + ms);
  const delay = Math.max(0, earliest - now);
  const timer = setTimeout(() => {
    mem.timer = undefined;
    lockExpiredOwners();
  }, delay);
  timer.unref?.();
  mem.timer = timer;
}

/** Lock every owner whose auto-lock deadline passed and arm the timer for the next one. */
function lockExpiredOwners(): void {
  const mem = memory();
  const minutes = mem.data.autoLockMinutes;
  if (minutes === null || mem.data.pinHash === null) {
    if (mem.timer) {
      clearTimeout(mem.timer);
      mem.timer = undefined;
    }
    return;
  }
  const now = Date.now();
  const ms = minutes * AUTO_LOCK_MINUTE_MS;
  const locked: string[] = [];
  for (const [owner, lastUse] of [...mem.owners]) {
    if (lastUse + ms <= now) {
      mem.owners.delete(owner);
      locked.push(owner);
    }
  }
  scheduleTimer();
  if (locked.length > 0) notify({ locked });
}

function checkWait(now: number): void {
  const mem = memory();
  if (mem.attempts.waitUntil > now) {
    const retryAfterMs = mem.attempts.waitUntil - now;
    throw lockError("pin_wait", "Too many wrong PINs; wait before trying again", retryAfterMs);
  }
}

function recordWrongPin(now: number): void {
  const mem = memory();
  mem.attempts.count += 1;
  if (mem.attempts.count >= MAX_WRONG_PINS_BEFORE_WAIT) {
    const waitMs = Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** (mem.attempts.count - MAX_WRONG_PINS_BEFORE_WAIT));
    mem.attempts.waitUntil = now + waitMs;
  }
}

function resetAttempts(): void {
  const mem = memory();
  mem.attempts.count = 0;
  mem.attempts.waitUntil = 0;
}

function requirePinPattern(pin: string): void {
  if (typeof pin !== "string" || !LOCK_PIN_PATTERN.test(pin)) throw lockError("invalid_pin", "The PIN must be 4 to 12 digits");
}


// ---------------------------------------------------------------------------- reads

export function lockConfigured(): boolean {
  return sync().pinHash !== null;
}

export function lockMarks(): { sessions: ReadonlySet<string>; workspaces: ReadonlySet<string> } {
  return sync().marks;
}

export function autoLockMinutes(): number | null {
  return sync().autoLockMinutes;
}

export function isOwnerUnlocked(owner: string | undefined): boolean {
  const data = sync();
  if (data.pinHash === null) return true;
  if (owner === undefined) return false;
  const mem = memory();
  if (!mem.owners.has(owner)) return false;
  const minutes = data.autoLockMinutes;
  if (minutes === null) return true;
  if ((mem.owners.get(owner) as number) + minutes * AUTO_LOCK_MINUTE_MS <= Date.now()) {
    lockExpiredOwners();
    return false;
  }
  return true;
}

export function isAnyoneUnlocked(): boolean {
  const data = sync();
  if (data.pinHash === null) return true;
  const mem = memory();
  if (mem.owners.size === 0) return false;
  if (data.autoLockMinutes !== null) lockExpiredOwners();
  return mem.owners.size > 0;
}

export function unlockRemainingMs(owner: string | undefined): number | null {
  const data = sync();
  if (data.pinHash === null || owner === undefined) return null;
  const mem = memory();
  const lastUse = mem.owners.get(owner);
  if (lastUse === undefined) return null;
  if (data.autoLockMinutes === null) return null;
  const remaining = lastUse + data.autoLockMinutes * AUTO_LOCK_MINUTE_MS - Date.now();
  if (remaining <= 0) {
    lockExpiredOwners();
    return null;
  }
  return remaining;
}

// ---------------------------------------------------------------------------- PIN / owner actions

export function setupPin(owner: string, pin: string): void {
  sync();
  const outcome = updateLock((current) => {
    if (current.pinHash !== null) throw lockError("pin_exists", "A PIN is already set");
    requirePinPattern(pin);
    return withData(current, { pinHash: hashPassword(pin) });
  });
  if (!outcome.saved) return;
  const mem = memory();
  resetAttempts();
  mem.owners.clear();
  mem.owners.set(owner, Date.now());
  scheduleTimer();
  notify({ locked: "all" });
}

export function unlockOwner(owner: string, pin: string): void {
  const data = sync();
  if (data.pinHash === null) throw lockError("no_pin", "No PIN is set");
  const now = Date.now();
  checkWait(now);
  if (typeof pin !== "string") throw lockError("invalid_pin", "The PIN must be 4 to 12 digits");
  requirePinPattern(pin);
  if (!verifyPassword(pin, data.pinHash)) {
    recordWrongPin(now);
    throw lockError("wrong_pin", "Wrong PIN");
  }
  resetAttempts();
  const mem = memory();
  mem.owners.set(owner, Date.now());
  scheduleTimer();
  notify({ locked: null });
}

export function changePin(owner: string, pin: string, next: string): void {
  sync();
  const now = Date.now();
  const outcome = updateLock((current) => {
    if (current.pinHash === null) throw lockError("no_pin", "No PIN is set");
    checkWait(now);
    if (typeof pin !== "string") throw lockError("invalid_pin", "The PIN must be 4 to 12 digits");
    requirePinPattern(pin);
    if (!verifyPassword(pin, current.pinHash)) {
      recordWrongPin(now);
      throw lockError("wrong_pin", "Wrong PIN");
    }
    resetAttempts();
    requirePinPattern(next);
    return withData(current, { pinHash: hashPassword(next) });
  });
  if (!outcome.saved) return;
  const mem = memory();
  mem.owners.clear();
  mem.owners.set(owner, Date.now());
  scheduleTimer();
  notify({ locked: "all" });
}

export function lockOwner(owner: string): void {
  const data = sync();
  if (data.pinHash === null) return;
  const mem = memory();
  if (!mem.owners.delete(owner)) return;
  scheduleTimer();
  notify({ locked: [owner] });
}

export function touchOwner(owner: string): void {
  const data = sync();
  if (data.pinHash === null) return;
  const mem = memory();
  if (!mem.owners.has(owner)) return;
  mem.owners.set(owner, Date.now());
  scheduleTimer();
}

export function setAutoLockMinutes(minutes: number | null): void {
  if (minutes !== null && (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0)) {
    throw lockError("invalid_request", "autoLockMinutes must be a positive number or null");
  }
  sync();
  const mem = memory();
  const outcome = updateLock((current) => {
    if (current.autoLockMinutes === minutes) return null;
    if (current.autoLockMinutes === null && minutes !== null) {
      // Turning auto-lock on counts from now for every unlocked browser: no touch was sent while it was off.
      const now = Date.now();
      for (const owner of mem.owners.keys()) mem.owners.set(owner, now);
    }
    return withData(current, { autoLockMinutes: minutes });
  });
  if (!outcome.saved) return;
  scheduleTimer();
  notify({ locked: null });
}

function setMark(set: ReadonlySet<string>, value: string, on: boolean): ReadonlySet<string> | null {
  if (on === set.has(value)) return null;
  const next = new Set(set);
  if (on) next.add(value);
  else next.delete(value);
  return next;
}

export function setSessionProtected(id: string, on: boolean): void {
  if (typeof id !== "string" || !id) throw lockError("invalid_request", "A session id is required");
  const outcome = updateLock((current) => {
    const sessions = setMark(current.sessions, id, on);
    return sessions ? withData(current, { sessions }) : null;
  });
  if (outcome.saved) notify({ locked: null });
}

export function setWorkspaceProtected(keys: readonly string[], on: boolean): void {
  if (!Array.isArray(keys) || keys.length === 0 || keys.some((key) => typeof key !== "string" || !key)) {
    throw lockError("invalid_request", "Workspace keys are required");
  }
  const outcome = updateLock((current) => {
    let next: Set<string> | null = null;
    if (on) {
      const primary = keys[0];
      if (!current.workspaces.has(primary)) {
        next = new Set(current.workspaces);
        next.add(primary);
      }
    } else {
      const removed = keys.filter((key) => current.workspaces.has(key));
      if (removed.length > 0) {
        next = new Set(current.workspaces);
        for (const key of removed) next.delete(key);
      }
    }
    return next ? withData(current, { workspaces: next }) : null;
  });
  if (outcome.saved) notify({ locked: null });
}

export function inheritSessionProtection(from: string, to: string): void {
  if (!from || !to || from === to) return;
  try {
    const outcome = updateLock((current) => {
      if (!current.sessions.has(from) || current.sessions.has(to)) return null;
      const sessions = new Set(current.sessions);
      sessions.add(to);
      return withData(current, { sessions });
    });
    if (outcome.saved) notify({ locked: null });
  } catch (error) {
    console.warn(`[omp-web] the lock mark of ${from} did not follow to ${to}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function forgetSessionProtection(ids: Iterable<string>): void {
  try {
    const wanted = [...ids].filter((id) => typeof id === "string" && id);
    if (wanted.length === 0) return;
    const outcome = updateLock((current) => {
      const removed = wanted.filter((id) => current.sessions.has(id));
      if (removed.length === 0) return null;
      const sessions = new Set(current.sessions);
      for (const id of removed) sessions.delete(id);
      return withData(current, { sessions });
    });
    if (outcome.saved) notify({ locked: null });
  } catch (error) {
    console.warn(`[omp-web] the lock marks of deleted sessions could not be removed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function onLockChange(listener: (change: { locked: string[] | "all" | null }) => void): () => void {
  const set = listeners();
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}
