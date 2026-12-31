import { chmodSync, closeSync, mkdirSync, openSync } from "fs";
import { Database } from "bun:sqlite";
import { isRecord } from "./type-guards";

/**
 * Opens a SQLite file that every omp-web sharing the agent directory may open at once
 * (a store owned by the web server, never by the daemon). The busy timeout and the WAL retry loop
 * serialize their writes; `synchronous = NORMAL` is the documented safe pairing with WAL (no corruption, only the
 * last commits can be lost on power failure). On a failure the connection is closed with `close(true)`, which
 * finalizes the statements still alive: without it the file stays open until GC, and Windows keeps it locked.
 */
export function openSharedSqlite(dir: string, path: string, { ownerOnly = false } = {}): Database {
  mkdirSync(dir, { recursive: true });
  // Owner-only before SQLite opens it: the file holds texts or keys. SQLite gives its -wal/-shm files the same mode.
  if (ownerOnly) {
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
  }
  const database = new Database(path);
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    // Switching a new database to WAL takes an exclusive lock that ignores busy_timeout; another omp-web may hold it.
    for (let attempt = 0; ; attempt++) {
      try {
        database.exec("PRAGMA journal_mode = WAL");
        break;
      } catch (error) {
        if (!isRecord(error) || error.errno !== 5 || attempt >= 250) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    database.exec("PRAGMA synchronous = NORMAL");
    return database;
  } catch (error) {
    database.close(true);
    throw error;
  }
}
