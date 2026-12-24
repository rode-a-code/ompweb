import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, beforeEach } from "node:test";

const { claimProviderReset } = await import("./provider-resets.ts");
const { savedResets } = await import("./provider-saved-resets.ts");
const { parseProviderUsageOutput } = await import("./provider-usage.ts");

const now = Date.parse("2026-12-24T15:00:00Z");
const claude = {
  availableCount: 1, redeemableCount: 1, nextCreditId: "full",
  credits: [{ id: "full", title: "One full reset", remainingCount: 1, usable: true, clears: ["anthropic:5h", "anthropic:7d", "anthropic:7d:fable", "anthropic:reset:seven_day_cowork"], expiresAt: "2026-12-25T07:59:00.000Z" }],
};

test("an account's saved resets show once, on its first row, with what the next one clears", () => {
  const limit = (scope) => ({ scope, amount: { usedFraction: 0.5 }, window: {} });
  const { reports } = parseProviderUsageOutput(JSON.stringify({ reports: [{
    provider: "anthropic", metadata: { email: "a@example.com", credentialId: 5 }, resetCredits: claude,
    limits: [limit({ windowId: "7d" }), limit({ windowId: "7d", tier: "fable" })],
  }] }), {}, now);
  assert.deepEqual(reports[0].resets, { available: 1, claimable: 1, credentialId: 5, creditId: "full", title: "One full reset", clears: ["5h", "7d", "7d fable"], expiresAt: Date.parse("2026-12-25T07:59:00Z") });
  assert.equal(reports[1].resets, undefined);
});

test("resets that cannot be spent now are counted but not claimable, and none at all shows nothing", () => {
  assert.equal(savedResets("openai-codex", { availableCount: 0 }, 2, now), undefined);
  assert.equal(savedResets("zai", undefined, 1, now), undefined);
  assert.equal(savedResets("anthropic", { ...claude, nextCreditId: undefined }, 5, now).claimable, 0);
  assert.deepEqual(savedResets("anthropic", { ...claude, redeemableCount: 0, reason: "cooling down" }, 5, now).reason, "cooling down");
  assert.equal(savedResets("openai-codex", { availableCount: 2 }, 2, now).claimable, 2);
});

let dir, previousBin;
const calls = async () => (await readFile(join(dir, "calls"), "utf8")).trim().split("\n").filter(Boolean);
/** What the stand-in omp lists, and how its claim ends. */
const answer = (account, claim = { code: 0, out: "Reset applied" }) => writeFile(join(dir, "answer.json"), JSON.stringify({ accounts: [{ provider: "anthropic", credentialId: 5, ...account }], claim }));

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "ompweb-provider-resets-"));
  const script = join(dir, "omp.cjs");
  await writeFile(script, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, "calls"), args.join(" ") + "\\n");
const { accounts, claim } = JSON.parse(fs.readFileSync(path.join(__dirname, "answer.json"), "utf8"));
if (args.includes("--json")) process.stdout.write(JSON.stringify({ accounts }));
else { (claim.code ? process.stderr : process.stdout).write(claim.out); process.exitCode = claim.code; }
`, { mode: 0o755 });
  const launcher = join(dir, "omp.cmd");
  await writeFile(launcher, `@node "%~dp0omp.cjs" %*\r\n`);
  previousBin = process.env.OMP_WEB_OMP_BIN;
  process.env.OMP_WEB_OMP_BIN = process.platform === "win32" ? launcher : script;
});
beforeEach(() => writeFile(join(dir, "calls"), ""));
after(async () => {
  if (previousBin === undefined) delete process.env.OMP_WEB_OMP_BIN;
  else process.env.OMP_WEB_OMP_BIN = previousBin;
  await rm(dir, { recursive: true, force: true });
});

const request = { provider: "anthropic", credentialId: 5, creditId: "full" };
const LIST = "usage reset --json --provider anthropic";

test("a claim spends the confirmed reset once", async () => {
  await answer(claude);
  const first = claimProviderReset(request);
  await assert.rejects(claimProviderReset(request), { code: "reset_in_progress" });
  assert.equal(await first, "Reset applied");
  assert.deepEqual(await calls(), [LIST, "usage reset anthropic/5"]);
});

test("nothing is spent when the reset is gone, changed, or could not be listed", async () => {
  for (const [account, code] of [
    [{ availableCount: 0, credits: [] }, "reset_unavailable"],
    [{ ...claude, nextCreditId: "other", credits: [{ ...claude.credits[0], id: "other" }] }, "reset_changed"],
    [{ ...claude, error: "Failed to load saved resets" }, "reset_list_failed"],
    [{ ...claude, credentialId: 6 }, "reset_list_failed"],
  ]) {
    await answer(account);
    await assert.rejects(claimProviderReset(request), { code });
  }
  assert.deepEqual(await calls(), [LIST, LIST, LIST, LIST]);
});

test("omp's refusal is passed on, and the account can be claimed for again", async () => {
  await answer(claude, { code: 1, out: "nothing to reset right now" });
  await assert.rejects(claimProviderReset(request), { code: "reset_refused", message: "nothing to reset right now" });
  await answer(claude);
  assert.equal(await claimProviderReset(request), "Reset applied");
});
