import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setSystemTime } from "bun:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { hashPassword, verifyPassword } = require("../bin/omp-web-password-hash.js");
const lock = await import("./session-lock.ts");
const launcher = fileURLToPath(new URL("../bin/omp-web.js", import.meta.url));

async function withAgentDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-lock-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    return await run(dir);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

function lockFilePath(dir) {
  return join(dir, "omp-web", "session-lock.json");
}

function readLockFile(dir) {
  return JSON.parse(readFileSync(lockFilePath(dir), "utf8"));
}

function thrown(run) {
  try {
    run();
  } catch (error) {
    return error;
  }
  assert.fail("expected a throw");
}

test("without a PIN owners are unlocked; setting one leaves the setter unlocked and another owner locked", async () => {
  await withAgentDir(async (dir) => {
    assert.equal(lock.lockConfigured(), false);
    assert.equal(lock.isOwnerUnlocked(undefined), true);
    assert.equal(lock.isOwnerUnlocked("alice"), true);
    assert.equal(lock.isAnyoneUnlocked(), true);
    assert.equal(lock.autoLockMinutes(), 30);
    assert.equal(lock.unlockRemainingMs("alice"), null);

    lock.setupPin("alice", "1234");
    assert.equal(lock.lockConfigured(), true);
    assert.ok(verifyPassword("1234", readLockFile(dir).pinHash));
    assert.equal(lock.isOwnerUnlocked("alice"), true);
    assert.equal(lock.isOwnerUnlocked("bob"), false);
    assert.equal(lock.isOwnerUnlocked(undefined), false);
    assert.equal(lock.isAnyoneUnlocked(), true);

    const again = thrown(() => lock.setupPin("bob", "9999"));
    assert.ok(again instanceof lock.LockError);
    assert.deepEqual([again.code, again.status], ["pin_exists", 409]);

    lock.lockOwner("alice");
    assert.equal(lock.isOwnerUnlocked("alice"), false);
    assert.equal(lock.isAnyoneUnlocked(), false);
  });
});

test("an invalid PIN is refused with invalid_pin", async () => {
  await withAgentDir(async () => {
    for (const pin of ["123", "1234567890123", "12ab", " 1234"]) {
      const error = thrown(() => lock.setupPin("alice", pin));
      assert.ok(error instanceof lock.LockError);
      assert.deepEqual([error.code, error.status], ["invalid_pin", 400], pin);
    }
    assert.equal(lock.lockConfigured(), false);
  });
});

test("five wrong PINs start a wait that doubles to an hour; checks during the wait are refused unchecked; a right PIN resets", async () => {
  try {
    await withAgentDir(async () => {
      lock.setupPin("alice", "1234");
      const wrong = () => {
        const error = thrown(() => lock.unlockOwner("bob", "0000"));
        assert.ok(error instanceof lock.LockError);
        return error;
      };
      for (let attempt = 0; attempt < 5; attempt++) {
        const error = wrong();
        assert.deepEqual([error.code, error.status], ["wrong_pin", 403]);
      }
      const waited = thrown(() => lock.unlockOwner("bob", "1234"));
      assert.ok(waited instanceof lock.LockError);
      assert.equal(waited.code, "pin_wait");
      assert.equal(waited.status, 429);
      assert.ok(waited.retryAfterMs > 25_000 && waited.retryAfterMs <= 30_000, `first wait ${waited.retryAfterMs}`);

      let expected = 30_000;
      for (let step = 0; step < 8 && expected < 3_600_000; step++) {
        const nextTime = Date.now() + expected + 1_000;
        setSystemTime(new Date(nextTime));
        const error = wrong();
        assert.equal(error.code, "wrong_pin");
        const wait = thrown(() => lock.unlockOwner("bob", "1234"));
        assert.equal(wait.code, "pin_wait");
        expected = Math.min(3_600_000, expected * 2);
        assert.ok(Math.abs(wait.retryAfterMs - expected) < 2_000, `wait ${wait.retryAfterMs} should be ~${expected}`);
      }
      assert.equal(expected, 3_600_000);

      setSystemTime(new Date(Date.now() + expected + 1_000));
      lock.unlockOwner("bob", "1234");
      assert.equal(lock.isOwnerUnlocked("bob"), true);
      lock.lockOwner("bob");
      for (let attempt = 0; attempt < 4; attempt++) assert.equal(wrong().code, "wrong_pin");
      lock.unlockOwner("bob", "1234");
      assert.equal(lock.isOwnerUnlocked("bob"), true);
    });
  } finally {
    setSystemTime();
  }
});

test("change-pin counts wrong PINs the same way and locks every other owner on success", async () => {
  try {
    await withAgentDir(async () => {
      lock.setupPin("alice", "1234");
      lock.unlockOwner("bob", "1234");
      assert.equal(lock.isOwnerUnlocked("bob"), true);

      for (let attempt = 0; attempt < 5; attempt++) {
        const error = thrown(() => lock.changePin("alice", "0000", "5678"));
        assert.equal(error.code, "wrong_pin");
      }
      const wait = thrown(() => lock.changePin("alice", "1234", "5678"));
      assert.equal(wait.code, "pin_wait");
      assert.ok(wait.retryAfterMs > 0);

      setSystemTime(new Date(Date.now() + wait.retryAfterMs + 1000));
      lock.changePin("alice", "1234", "5678");
      assert.equal(lock.isOwnerUnlocked("alice"), true);
      assert.equal(lock.isOwnerUnlocked("bob"), false);
      const old = thrown(() => lock.unlockOwner("bob", "1234"));
      assert.equal(old.code, "wrong_pin");
      lock.unlockOwner("bob", "5678");
      assert.equal(lock.isOwnerUnlocked("bob"), true);
    });
  } finally {
    setSystemTime();
  }
});

test("auto-lock fires after the configured idle time, touch extends it, and null never locks", async () => {
  await withAgentDir(async () => {
    const changes = [];
    const off = lock.onLockChange((change) => changes.push(change));
    try {
      lock.setupPin("auto", "1234");
      lock.setAutoLockMinutes(0.005); // 300 ms
      assert.equal(lock.autoLockMinutes(), 0.005);
      const remaining = lock.unlockRemainingMs("auto");
      assert.ok(remaining > 0 && remaining <= 300, `remaining ${remaining}`);

      await new Promise((resolve) => setTimeout(resolve, 120));
      lock.touchOwner("auto");
      await new Promise((resolve) => setTimeout(resolve, 110));
      assert.equal(lock.isOwnerUnlocked("auto"), true, "touch extended the unlock");
      await new Promise((resolve) => setTimeout(resolve, 320));
      assert.equal(lock.isOwnerUnlocked("auto"), false, "auto-lock fired without further use");
      assert.ok(changes.some((change) => Array.isArray(change.locked) && change.locked.includes("auto")));

      lock.unlockOwner("auto", "1234");
      lock.setAutoLockMinutes(null);
      assert.equal(lock.unlockRemainingMs("auto"), null);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(lock.isOwnerUnlocked("auto"), true, "null never locks");
    } finally {
      off();
    }
  });
});

test("a moved session keeps both ids marked", async () => {
  await withAgentDir(async () => {
    lock.setupPin("alice", "1234");
    lock.setSessionProtected("moved-from", true);
    lock.inheritSessionProtection("moved-from", "moved-to");
    const marks = lock.lockMarks().sessions;
    assert.equal(marks.has("moved-from"), true, "the original transcript stays protected");
    assert.equal(marks.has("moved-to"), true, "the new id is protected too");
  });
});

test("a PIN reset on disk also ends a wrong-PIN wait", async () => {
  await withAgentDir(async (dir) => {
    lock.setupPin("alice", "1234");
    for (let attempt = 0; attempt < 5; attempt++) {
      assert.equal(thrown(() => lock.unlockOwner("bob", "0000")).code, "wrong_pin");
    }
    assert.equal(thrown(() => lock.unlockOwner("bob", "1234")).code, "pin_wait");

    const file = readLockFile(dir);
    file.pinHash = hashPassword("5678");
    writeFileSync(lockFilePath(dir), `${JSON.stringify(file, null, 2)}\n`, "utf8");
    const later = new Date(Date.now() + 2000);
    utimesSync(lockFilePath(dir), later, later);

    lock.unlockOwner("bob", "5678");
    assert.equal(lock.isOwnerUnlocked("bob"), true);
  });
});

test("turning auto-lock on resets every unlocked owner's idle clock", async () => {
  try {
    await withAgentDir(async () => {
      lock.setupPin("alice", "1234");
      lock.unlockOwner("bob", "1234");
      lock.setAutoLockMinutes(null);
      setSystemTime(new Date(Date.now() + 2 * 60 * 60_000));
      lock.setAutoLockMinutes(30);
      assert.equal(lock.isOwnerUnlocked("alice"), true);
      assert.equal(lock.isOwnerUnlocked("bob"), true);
      const remaining = lock.unlockRemainingMs("alice");
      assert.ok(remaining > 29 * 60_000 && remaining <= 30 * 60_000, `remaining ${remaining}`);
      lock.setAutoLockMinutes(null);
      lock.lockOwner("alice");
      lock.lockOwner("bob");
    });
  } finally {
    setSystemTime();
  }
});

test("a changed PIN hash on disk locks everyone; marks stay", async () => {
  await withAgentDir(async (dir) => {
    lock.setupPin("alice", "1234");
    lock.unlockOwner("bob", "1234");
    lock.setSessionProtected("s1", true);
    lock.setWorkspaceProtected(["/w"], true);
    assert.equal(lock.isOwnerUnlocked("bob"), true);

    const changes = [];
    const off = lock.onLockChange((change) => changes.push(change));
    try {
      const file = readLockFile(dir);
      file.pinHash = hashPassword("5678");
      writeFileSync(lockFilePath(dir), `${JSON.stringify(file, null, 2)}\n`, "utf8");
      const later = new Date(Date.now() + 2000);
      utimesSync(lockFilePath(dir), later, later);

      assert.equal(lock.isOwnerUnlocked("alice"), false);
      assert.equal(lock.isOwnerUnlocked("bob"), false);
      assert.ok(changes.some((change) => change.locked === "all"));
      assert.ok(lock.lockMarks().sessions.has("s1"));
      assert.ok(lock.lockMarks().workspaces.has("/w"));
      lock.unlockOwner("bob", "5678");
      assert.equal(lock.isOwnerUnlocked("bob"), true);
    } finally {
      off();
    }
  });
});

test("a damaged file keeps the last readable copy and is never overwritten; with no copy the lock stays off", async () => {
  await withAgentDir(async (dir) => {
    mkdirSync(join(dir, "omp-web"), { recursive: true });
    writeFileSync(lockFilePath(dir), "{broken", "utf8");
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
      assert.equal(lock.lockConfigured(), false);
      assert.deepEqual([...lock.lockMarks().sessions], []);
      assert.equal(thrown(() => lock.setupPin("alice", "1234")).name, "Error");
      assert.equal(readFileSync(lockFilePath(dir), "utf8"), "{broken");
      assert.equal(thrown(() => lock.setSessionProtected("s1", true)).name, "Error");
      assert.equal(readFileSync(lockFilePath(dir), "utf8"), "{broken");
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(warnings.length >= 1);
  });

  await withAgentDir(async (dir) => {
    lock.setupPin("alice", "1234");
    lock.setSessionProtected("s1", true);
    writeFileSync(lockFilePath(dir), "not json at all", "utf8");
    const later = new Date(Date.now() + 2000);
    utimesSync(lockFilePath(dir), later, later);
    assert.equal(lock.lockConfigured(), true, "last readable copy kept");
    assert.ok(lock.lockMarks().sessions.has("s1"));
    const error = thrown(() => lock.setSessionProtected("s2", true));
    assert.ok(error instanceof Error);
    assert.equal(readFileSync(lockFilePath(dir), "utf8"), "not json at all");
  });
});

test("marks persist with unknown fields, inherit and forget", async () => {
  await withAgentDir(async (dir) => {
    lock.setupPin("alice", "1234");
    const file = readLockFile(dir);
    file.customField = { keep: true };
    writeFileSync(lockFilePath(dir), `${JSON.stringify(file, null, 2)}\n`, "utf8");
    const later = new Date(Date.now() + 2000);
    utimesSync(lockFilePath(dir), later, later);

    lock.setSessionProtected("s1", true);
    lock.setSessionProtected("s2", true);
    lock.setWorkspaceProtected(["/a", "/a-old"], true);
    const saved = readLockFile(dir);
    assert.deepEqual(saved.customField, { keep: true });
    assert.deepEqual(saved.sessions, ["s1", "s2"]);
    assert.deepEqual(saved.workspaces, ["/a"]);

    lock.inheritSessionProtection("s1", "fork");
    assert.ok(lock.lockMarks().sessions.has("fork"));
    assert.ok(lock.lockMarks().sessions.has("s1"), "the original id stays marked (its transcript stays on disk)");
    lock.inheritSessionProtection("unmarked", "nope");
    assert.equal(lock.lockMarks().sessions.has("nope"), false);

    lock.forgetSessionProtection(["s2", "s1", "fork"]);
    assert.equal(lock.lockMarks().sessions.size, 0);

    lock.setWorkspaceProtected(["/a", "/a-old"], false);
    assert.equal(lock.lockMarks().workspaces.size, 0);
  });
});

test("a failed lock-file read is not remembered as its state", async () => {
  await withAgentDir(async (dir) => {
    mkdirSync(join(dir, "omp-web"), { recursive: true });
    writeFileSync(lockFilePath(dir), JSON.stringify({ version: 1, pinHash: null, autoLockMinutes: 30, sessions: ["s-retry"], workspaces: [] }));
    const script = join(dir, "retry.mjs");
    writeFileSync(script, `
      import { mock } from "bun:test";
      import * as fs from "node:fs";
      const real = { ...fs };
      let fail = true;
      mock.module("node:fs", () => ({
        ...real,
        readFileSync(file, ...rest) {
          if (fail && String(file).endsWith("session-lock.json")) {
            fail = false;
            const error = new Error("busy");
            error.code = "EBUSY";
            throw error;
          }
          return real.readFileSync(file, ...rest);
        },
      }));
      const lock = await import(process.env.LOCK_MODULE);
      const first = lock.lockMarks().sessions.has("s-retry");
      const second = lock.lockMarks().sessions.has("s-retry");
      if (first || !second) { console.error(JSON.stringify({ first, second })); process.exit(1); }
    `);
    const result = spawnSync(process.execPath, [script], {
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: dir,
        LOCK_MODULE: new URL("./session-lock.ts", import.meta.url).href,
        NODE_NO_WARNINGS: "1",
      },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
});

test("ompweb reset-pin replaces the hash in the running server's state, keeps marks and locks everyone", async () => {
  await withAgentDir(async (dir) => {
    lock.setupPin("alice", "1234");
    lock.unlockOwner("bob", "1234");
    lock.setSessionProtected("s1", true);

    const result = spawnSync("node", [launcher, "reset-pin"], {
      env: { ...process.env, PI_CODING_AGENT_DIR: dir },
      input: "567890\n",
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes("567890"));
    const file = readLockFile(dir);
    assert.deepEqual(file.sessions, ["s1"]);
    assert.ok(verifyPassword("567890", file.pinHash));
    assert.equal(lock.isOwnerUnlocked("alice"), false);
    assert.equal(lock.isOwnerUnlocked("bob"), false);
    lock.unlockOwner("alice", "567890");
    assert.equal(lock.isOwnerUnlocked("alice"), true);
  });
});
