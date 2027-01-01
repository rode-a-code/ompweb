"use strict";

// `ompweb reset-pin`: reads a new PIN from stdin (twice with confirmation on
// a terminal, like `hash-password`) and replaces the PIN hash in
// <agent dir>/omp-web/session-lock.json under the same cross-process lock the
// server uses. Marks and settings stay; a running server re-reads the changed
// hash and locks every browser. Refuses when no PIN is set or the file is
// unreadable, and never overwrites a damaged file.

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, existsSync, writeFileSync } = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { homedir } = require("node:os");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { dirname, join, resolve } = require("node:path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { hashPassword, isPasswordHash } = require("./omp-web-password-hash");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { promptPassword } = require("./omp-web-hash-password");

const PIN_PATTERN = /^\d{4,12}$/;
const DEFAULT_AUTO_LOCK_MINUTES = 30;

/** The agent directory omp resolves on this machine: PI_CODING_AGENT_DIR, else ~/.omp/agent (PI_CONFIG_DIR renames .omp). */
function agentDir(env = process.env) {
  const override = env.PI_CODING_AGENT_DIR;
  if (override) return resolve(override);
  return join(homedir(), env.PI_CONFIG_DIR || ".omp", "agent");
}

function lockPath(agentDirPath) {
  return join(agentDirPath, "omp-web", "session-lock.json");
}

function lockFilePath(agentDirPath) {
  return join(agentDirPath, "omp-web", "session-lock.lock.sqlite");
}

/** Read and validate the state file; null when it does not exist. A damaged or other-version file throws. */
function readState(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return null;
    throw error;
  }
  let file;
  try {
    file = JSON.parse(raw);
  } catch (error) {
    throw new Error(`the session lock file is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!file || typeof file !== "object" || Array.isArray(file)) throw new Error("the session lock file is not a JSON object");
  if (file.version !== 1) throw new Error(`the session lock file has an unsupported version (${String(file.version)})`);
  let pinHash = null;
  if (file.pinHash !== undefined && file.pinHash !== null && file.pinHash !== "") {
    if (typeof file.pinHash !== "string" || !isPasswordHash(file.pinHash)) throw new Error("the session lock file has an invalid PIN hash");
    pinHash = file.pinHash;
  }
  for (const [field, value] of [["sessions", file.sessions], ["workspaces", file.workspaces]]) {
    if (value !== undefined && (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.length === 0))) {
      throw new Error(`the session lock file has an invalid ${field} list`);
    }
  }
  if (file.autoLockMinutes !== undefined && file.autoLockMinutes !== null
    && !(typeof file.autoLockMinutes === "number" && Number.isFinite(file.autoLockMinutes) && file.autoLockMinutes > 0)) {
    throw new Error("the session lock file has an invalid autoLockMinutes");
  }
  return { file, pinHash };
}

function writeAtomically(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 0xffffff).toString(16)}`;
  try {
    writeFileSync(temp, text, { encoding: "utf8", mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  } finally {
    try {
      if (existsSync(temp)) rmSync(temp);
    } catch {
      // ignore cleanup failures
    }
  }
}

/** Replace only the PIN hash, under the server's lock file, keeping every other field (known and unknown). */
function updatePinHash(dir, newHash) {
  const path = lockPath(dir);
  mkdirSync(dirname(path), { recursive: true });
  const lockFile = lockFilePath(dir);
  closeSync(openSync(lockFile, "a", 0o600));
  chmodSync(lockFile, 0o600);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require("node:sqlite");
  const lock = new DatabaseSync(lockFile);
  try {
    lock.exec("PRAGMA busy_timeout = 5000");
    lock.exec("BEGIN IMMEDIATE");
    const state = readState(path);
    if (!state || state.pinHash === null) throw new Error("No PIN is set. Set one in ompweb first.");
    const next = {
      version: 1,
      ...state.file,
      pinHash: newHash,
      autoLockMinutes: state.file.autoLockMinutes === undefined ? DEFAULT_AUTO_LOCK_MINUTES : state.file.autoLockMinutes,
      sessions: Array.isArray(state.file.sessions) ? state.file.sessions : [],
      workspaces: Array.isArray(state.file.workspaces) ? state.file.workspaces : [],
    };
    writeAtomically(path, `${JSON.stringify(next, null, 2)}\n`);
    lock.exec("COMMIT");
  } catch (error) {
    if (lock.isTransaction) {
      try {
        lock.exec("ROLLBACK");
      } catch {
        // already closed
      }
    }
    throw error;
  } finally {
    lock.close();
  }
}

/**
 * `ompweb reset-pin`: ask for a new PIN and write its hash into the session
 * lock state. @returns {Promise<number>} process exit code
 */
async function runResetPinCommand(options = {}) {
  const { stdout = process.stdout, stderr = process.stderr, env = process.env, confirm } = options;
  const dir = agentDir(env);
  try {
    const state = readState(lockPath(dir));
    if (!state || state.pinHash === null) {
      stderr.write("No PIN is set. Set one in ompweb first.\n");
      return 1;
    }
  } catch (error) {
    stderr.write(`Could not read the session lock file: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  let pin;
  try {
    pin = await promptPassword({ confirm: confirm ?? process.stdin.isTTY, label: "New PIN" });
  } catch (error) {
    stderr.write(`Could not read the PIN: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (pin === null) {
    stderr.write("Cancelled.\n");
    return 1;
  }
  if (!PIN_PATTERN.test(pin)) {
    stderr.write("The PIN must be 4 to 12 digits.\n");
    return 1;
  }
  try {
    updatePinHash(dir, hashPassword(pin));
  } catch (error) {
    stderr.write(`Could not reset the PIN: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  stdout.write("PIN updated. Protected sessions and workspaces were kept; every browser is locked.\n");
  return 0;
}

module.exports = { runResetPinCommand };
