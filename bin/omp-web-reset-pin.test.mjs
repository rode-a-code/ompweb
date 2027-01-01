import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { hashPassword, verifyPassword } = require("./omp-web-password-hash.js");
const launcher = fileURLToPath(new URL("./omp-web.js", import.meta.url));

function withAgentDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "ompweb-reset-pin-"));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function statePath(dir) {
  return join(dir, "omp-web", "session-lock.json");
}

function writeState(dir, state) {
  mkdirSync(join(dir, "omp-web"), { recursive: true });
  writeFileSync(statePath(dir), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function runReset(dir, input) {
  return spawnSync("node", [launcher, "reset-pin"], {
    env: { ...process.env, PI_CODING_AGENT_DIR: dir },
    input,
    encoding: "utf8",
    timeout: 20_000,
  });
}

test("reset-pin refuses when no PIN is set", () => {
  withAgentDir((dir) => {
    const result = runReset(dir, "123456\n");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /No PIN is set/);
    assert.doesNotMatch(result.stdout, /PIN updated/);
  });
});

test("reset-pin rejects a non-digit PIN and leaves the file untouched", () => {
  withAgentDir((dir) => {
    const initial = {
      version: 1,
      pinHash: hashPassword("1234"),
      autoLockMinutes: 15,
      sessions: ["s1"],
      workspaces: ["/w"],
      note: "keep-me",
    };
    writeState(dir, initial);
    const before = readFileSync(statePath(dir), "utf8");
    for (const bad of ["12ab\n", "123\n", "1234567890123\n"]) {
      const result = runReset(dir, bad);
      assert.equal(result.status, 1, bad);
      assert.match(result.stderr, /4 to 12 digits/);
      assert.equal(readFileSync(statePath(dir), "utf8"), before);
    }
  });
});

test("reset-pin writes a new hash, keeps marks and settings, and never prints the PIN", () => {
  withAgentDir((dir) => {
    const initial = {
      version: 1,
      pinHash: hashPassword("1234"),
      autoLockMinutes: 15,
      sessions: ["s1"],
      workspaces: ["/w"],
      note: "keep-me",
    };
    writeState(dir, initial);
    const result = runReset(dir, "567890\n");
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /567890/);
    const saved = JSON.parse(readFileSync(statePath(dir), "utf8"));
    assert.equal(saved.version, 1);
    assert.equal(verifyPassword("567890", saved.pinHash), true);
    assert.equal(verifyPassword("1234", saved.pinHash), false);
    assert.deepEqual(saved.sessions, ["s1"]);
    assert.deepEqual(saved.workspaces, ["/w"]);
    assert.equal(saved.autoLockMinutes, 15);
    assert.equal(saved.note, "keep-me");
  });
});

test("reset-pin refuses a damaged lock file instead of overwriting it", () => {
  withAgentDir((dir) => {
    mkdirSync(join(dir, "omp-web"), { recursive: true });
    writeFileSync(statePath(dir), "{not json", "utf8");
    const result = runReset(dir, "123456\n");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /not valid JSON/);
    assert.equal(readFileSync(statePath(dir), "utf8"), "{not json");

    writeFileSync(statePath(dir), JSON.stringify({ version: 1, pinHash: "not-a-hash", sessions: [], workspaces: [] }), "utf8");
    const badHash = readFileSync(statePath(dir), "utf8");
    const second = runReset(dir, "123456\n");
    assert.equal(second.status, 1);
    assert.match(second.stderr, /invalid PIN hash/);
    assert.equal(readFileSync(statePath(dir), "utf8"), badHash);
  });
});

test("the launcher help lists reset-pin", () => {
  const result = spawnSync("node", [launcher, "--help"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /reset-pin/);
});
