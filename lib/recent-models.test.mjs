import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const MINUTE = 60_000;

/** A temp agent directory with the usage database closed again afterwards, and an empty cache. */
async function withAgentDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "omp-recent-models-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const { closeUsageDatabase, getUsageDatabase } = await import("./usage-db.ts");
  const { recentModelKeys } = await import("./recent-models.ts");
  globalThis.__ompRecentModels = undefined;
  try {
    await run(dir, { recentModelKeys, getUsageDatabase });
  } finally {
    closeUsageDatabase();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One usage row per `provider:model` pair: the first at minute `at`, each next one newer. */
function recordUses(db, uses, at = 0) {
  const insert = db.prepare(`INSERT INTO usage_records
    (file_path, session_id, session_cwd, timestamp, provider, model, input_tokens, output_tokens, reasoning_tokens,
     cache_read_tokens, cache_write_tokens, total_tokens, cost, cache_savings, cost_quality)
    VALUES ('session.jsonl', 'session', '/cwd', ?, ?, ?, 1, 1, 0, 0, 0, 2, 0, 0, '')`);
  db.exec("BEGIN");
  uses.forEach(([provider, model], index) => insert.run(at * MINUTE + index, provider, model));
  db.exec("COMMIT;");
}

test("without a usage database nothing is recent, and none is created", async () => {
  await withAgentDir(async (dir, { recentModelKeys }) => {
    assert.deepEqual(recentModelKeys(), []);
    assert.equal(existsSync(join(dir, "usage.db")), false);
  });
});

test("the most used models first, the newest first among equals, at most 12", async () => {
  await withAgentDir(async (_dir, { recentModelKeys, getUsageDatabase }) => {
    const db = getUsageDatabase();
    const others = Array.from({ length: 10 }, (_, index) => [`p${index}`, "m"]);
    // Oldest first: GPT once, Opus twice, Sonnet twice and newer; the thirteenth model drops off.
    recordUses(db, [["openai", "gpt-5.2"], ["anthropic", "opus-5.6"], ["anthropic", "opus-5.6"], ["anthropic", "sonnet-5.6"], ["anthropic", "sonnet-5.6"], ...others]);
    const newestFirst = others.slice().reverse().map(([provider]) => `${provider}:m`);
    assert.deepEqual(recentModelKeys(), ["anthropic:sonnet-5.6", "anthropic:opus-5.6", ...newestFirst]);
  });
});

test("only the 20 000 newest uses count, whatever order they were recorded in", async () => {
  await withAgentDir(async (_dir, { recentModelKeys, getUsageDatabase }) => {
    const db = getUsageDatabase();
    recordUses(db, Array(20_000).fill(["new", "model"]), 10);
    recordUses(db, Array(20_000).fill(["old", "model"]));
    assert.deepEqual(recentModelKeys(), ["new:model"]);
  });
});

test("the answer stands for 10 minutes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  await withAgentDir(async (_dir, { recentModelKeys, getUsageDatabase }) => {
    const db = getUsageDatabase();
    recordUses(db, [["anthropic", "opus-5.6"]]);
    assert.deepEqual(recentModelKeys(), ["anthropic:opus-5.6"]);
    recordUses(db, [["zai", "glm-5.4"], ["zai", "glm-5.4"]], 1);
    assert.deepEqual(recentModelKeys(), ["anthropic:opus-5.6"], "cached");
    t.mock.timers.tick(10 * MINUTE + 1);
    assert.deepEqual(recentModelKeys(), ["zai:glm-5.4", "anthropic:opus-5.6"]);
  });
});

test("a database that cannot be read is an error, answered with nothing", async () => {
  await withAgentDir(async (dir, { recentModelKeys }) => {
    mkdirSync(join(dir, "usage.db"));
    assert.deepEqual(recentModelKeys(), []);
  });
});
