import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, before, beforeEach } from "node:test";

const { claimProviderReset, claimRecorded, soonestCreditId, spendProviderReset, sweepResetRecords } = await import("./provider-resets.ts");
const { savedResets } = await import("./provider-saved-resets.ts");
const { getProviderUsage, parseProviderUsageOutput } = await import("./provider-usage.ts");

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
  assert.deepEqual(reports[0].resets, [{ available: 1, claimable: 1, credentialId: 5, creditId: "full", title: "One full reset", clears: ["5h", "7d", "7d fable"], expiresAt: Date.parse("2026-12-25T07:59:00Z"), nextExpiresAt: Date.parse("2026-12-25T07:59:00Z") }]);
  assert.equal(reports[1].resets, undefined);
});

test("resets that cannot be spent now are counted but not claimable, and none at all shows nothing", () => {
  assert.equal(savedResets("openai-codex", { availableCount: 0 }, 2, now), undefined);
  assert.equal(savedResets("zai", undefined, 1, now), undefined);
  assert.equal(savedResets("anthropic", { ...claude, nextCreditId: undefined }, 5, now).claimable, 0);
  assert.deepEqual(savedResets("anthropic", { ...claude, redeemableCount: 0, reason: "cooling down" }, 5, now).reason, "cooling down");
  assert.equal(savedResets("openai-codex", { availableCount: 2 }, 2, now).claimable, 2);
});

let dir, previousBin, previousAgentDir;
const calls = async () => (await readFile(join(dir, "calls"), "utf8")).trim().split("\n").filter(Boolean);
/** The records under the agent dir that keep two ompweb servers from spending one use twice. */
const records = async () => readdir(join(dir, "omp-web", "reset-claims")).catch(() => []);
const recordBodies = async () => Promise.all((await records()).map(async (name) => JSON.parse(await readFile(join(dir, "omp-web", "reset-claims", name), "utf8"))));
const forgetRecords = () => rm(join(dir, "omp-web", "reset-claims"), { recursive: true, force: true });
/** What the stand-in omp lists for an account, and how its claim ends. */
const answer = (account, claim = { code: 0, out: "Reset applied" }, who = { provider: "anthropic", credentialId: 5 }) =>
  writeFile(join(dir, "answer.json"), JSON.stringify({ accounts: [{ ...who, ...account }], claim }));

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "ompweb-provider-resets-"));
  const script = join(dir, "omp.cjs");
  await writeFile(script, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, "calls"), args.join(" ") + "\\n");
if (args[0] === "token") { process.stdout.write("plan-key\\n"); process.exit(0); }
const { accounts, claim, reports } = JSON.parse(fs.readFileSync(path.join(__dirname, "answer.json"), "utf8"));
if (reports && args[0] === "usage" && args[1] !== "reset") process.stdout.write(JSON.stringify({ reports }));
else if (args.includes("--json")) process.stdout.write(JSON.stringify({ accounts }));
else { (claim.code ? process.stderr : process.stdout).write(claim.out); process.exitCode = claim.code; }
`, { mode: 0o755 });
  const launcher = join(dir, "omp.cmd");
  await writeFile(launcher, `@node "%~dp0omp.cjs" %*\r\n`);
  previousBin = process.env.OMP_WEB_OMP_BIN;
  process.env.OMP_WEB_OMP_BIN = process.platform === "win32" ? launcher : script;
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
});
beforeEach(() => writeFile(join(dir, "calls"), ""));
after(async () => {
  if (previousBin === undefined) delete process.env.OMP_WEB_OMP_BIN;
  else process.env.OMP_WEB_OMP_BIN = previousBin;
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(dir, { recursive: true, force: true });
});

const request = { provider: "anthropic", credentialId: 5, creditId: "full" };
const LIST = "usage reset --json --provider anthropic";
const SPEND = "usage reset anthropic/5";
const REFUSED = "ada (Anthropic): nothing to reset right now — your covered limits aren't constrained, so no credit was spent.";
const UNCONFIRMED = "ada (Anthropic): couldn't confirm whether the reset applied — check /usage before trying again — fetch failed";

test("a claim spends the confirmed reset once", async () => {
  await answer(claude);
  const first = claimProviderReset(request);
  await assert.rejects(claimProviderReset(request), { code: "reset_in_progress" });
  assert.equal(await first, "Reset applied");
  assert.deepEqual(await calls(), [LIST, SPEND]);
});

test("a claim leaves a record that keeps an automatic attempt from spending that use again, while the user's own click still goes through", async () => {
  await forgetRecords();
  await answer(claude);
  assert.equal(await claimProviderReset(request), "Reset applied");
  const [record] = await recordBodies();
  assert.deepEqual([record.outcome, record.provider, record.credentialId, record.creditId, record.remaining, record.expiresAt], ["used", "anthropic", 5, "full", 1, Date.parse("2026-12-25T07:59:00Z")]);
  // The listing still offers it: the record says that use was spent already.
  assert.deepEqual(await spendProviderReset(request), { left: "used" });
  assert.equal(await claimProviderReset(request), "Reset applied");
  assert.deepEqual(await calls(), [LIST, SPEND, LIST, LIST, SPEND]);
});

test("a claim does not get in the way of an attempt under way in the other ompweb", async () => {
  await forgetRecords();
  const inFlight = { ...request, creditId: "in-flight" };
  await answer({ ...claude, nextCreditId: "in-flight", credits: [{ ...claude.credits[0], id: "in-flight" }] });
  const { promise, resolve } = Promise.withResolvers();
  const automatic = claimRecorded(inFlight, { list: async () => ({ expiresAt: Date.parse("2026-12-25T07:59:00.000Z") }), spend: () => promise }, "skip");
  await assert.rejects(claimProviderReset(inFlight), { code: "reset_in_progress" });
  resolve("Reset applied");
  assert.deepEqual(await automatic, { spent: "Reset applied" });
  assert.deepEqual(await calls(), [LIST]);
});

test("a refusal that spent nothing leaves no record, an outcome nobody heard keeps one", async (t) => {
  await forgetRecords();
  await answer(claude, { code: 1, out: REFUSED });
  await assert.rejects(claimProviderReset(request), { code: "reset_refused" });
  assert.deepEqual(await records(), []);
  answerZai(t, () => new Response("<html>bad gateway</html>", { status: 502 }));
  await assert.rejects(claimProviderReset(glm), { code: "reset_unconfirmed" });
  assert.equal((await records()).length, 1);
});

test("nothing is spent when the reset is gone, changed, or could not be listed", async () => {
  for (const [account, code] of [
    [{ availableCount: 0, credits: [] }, "reset_gone"],
    [{ ...claude, nextCreditId: "other", credits: [{ ...claude.credits[0], id: "other" }] }, "reset_gone"],
    [{ ...claude, nextCreditId: "other", credits: [...claude.credits, { ...claude.credits[0], id: "other" }] }, "reset_changed"],
    [{ ...claude, redeemableCount: 0, reason: "cooling down" }, "reset_unavailable"],
    [{ ...claude, error: "Failed to load saved resets" }, "reset_list_failed"],
    [{ ...claude, credentialId: 6 }, "reset_list_failed"],
  ]) {
    await answer(account);
    await assert.rejects(claimProviderReset(request), { code });
  }
  assert.deepEqual(await calls(), [LIST, LIST, LIST, LIST, LIST, LIST]);
});

test("omp's refusal is passed on, and the account can be claimed for again", async () => {
  await answer(claude, { code: 1, out: REFUSED });
  await assert.rejects(claimProviderReset(request), { code: "reset_refused", message: REFUSED });
  await answer(claude);
  assert.equal(await claimProviderReset(request), "Reset applied");
});

test("only what omp says spent nothing is a refusal; any other failing exit may have spent the reset, so it is not confirmed", async () => {
  await forgetRecords();
  const refused = [
    "ada (Anthropic): that reset was already redeemed.",
    "ada (Anthropic): no saved resets available to spend.",
    "ada (Anthropic): couldn't load this account's saved resets (network/auth) — nothing was spent, try again.",
    "ada (Anthropic): the omp pass plan is not active, so no reset was spent.",
    "ada (Anthropic): the reset offer changed — nothing was spent; reopen /usage reset.",
    "ada (Anthropic): could not authenticate this account — try /login.",
    "ada (Anthropic): reset was not confirmed (ineligible)",
    "ada (Anthropic): reset was not confirmed (rate_limited) — cooling down",
    "ada (Anthropic): reset was not confirmed (http_404)",
    "ada [Anthropic]: no saved resets usable right now (cooling down).",
    "ada [Anthropic]: saved resets unavailable (token expired), so nothing was spent.",
    "ada (Anthropic): another omp process spent a saved reset on this account 12s ago, so this one was not spent. Check `omp usage` before spending another.",
    "ada (Anthropic): another omp process started spending a saved reset on this account 5s ago, so nothing was spent. Try again in a minute.",
    "ada (Anthropic): this login stores no account id or email to fence the spend against other omp processes, so nothing was spent. Run `omp` and use /login to sign in to it again.",
    "Could not find the stored account ada (Anthropic).",
    "ada · Acme (Anthropic): that reset was already redeemed.",
    "\x1b[31mada (Anthropic): that reset was already redeemed.\x1b[39m",
    "Loading auth storage\nada (Anthropic): that reset was already redeemed.\n",
  ];
  const unknown = [
    "ada (Anthropic): couldn't confirm whether the reset applied — check /usage before trying again — fetch failed",
    "ada (Anthropic): reset was not confirmed (http_500)",
    "ada (Anthropic): reset was not confirmed (http_502) — upstream",
    "ada (Anthropic): reset was not confirmed (http_408)",
    "ada (Anthropic): reset was not confirmed (reset_unconfirmed)",
    "ada (Anthropic): couldn't confirm whether the reset applied — check /usage before trying again — x): that reset was already redeemed.",
    "ada (Anthropic): a reset is already in progress.",
    "Error: the marker could not be written\n    at withFileLock (node:internal)",
    "",
  ];
  for (const out of refused) {
    await answer(claude, { code: 1, out });
    await assert.rejects(claimProviderReset(request), { code: "reset_refused", message: out.replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n").pop() }, out);
    assert.deepEqual(await records(), [], out);
  }
  for (const out of unknown) {
    await forgetRecords();
    await answer(claude, { code: 1, out });
    const expected = out.split("\n")[0] || "omp did not report the result. The reset may have been used: check the usage before trying again.";
    await assert.rejects(claimProviderReset(request), { code: "reset_unconfirmed", message: expected }, out);
    const [record] = await recordBodies();
    assert.equal(record.outcome, "unconfirmed", out);
    // The record keeps an automatic attempt from trying that use again.
    await answer(claude);
    assert.deepEqual(await spendProviderReset(request), { left: "unconfirmed" }, out);
  }
  assert.deepEqual((await calls()).slice(-3), [LIST, SPEND, LIST]);
});

const grant = { ...claude, availableCount: 2, redeemableCount: 2, credits: [{ ...claude.credits[0], remainingCount: 2 }] };
const oneLeft = { ...claude, availableCount: 1, redeemableCount: 1, credits: [{ ...claude.credits[0], remainingCount: 1 }] };

test("a credit with several uses is attempted again once the listing counts fewer than an earlier attempt saw", async () => {
  await forgetRecords();
  // By hand yesterday: one of its two uses.
  await answer(grant);
  assert.equal(await claimProviderReset(request), "Reset applied");
  // The listing still counts two: that use was spent already.
  assert.deepEqual(await spendProviderReset(request), { left: "used" });
  await answer(oneLeft);
  assert.deepEqual(await spendProviderReset(request), { spent: "Reset applied" });
  assert.deepEqual((await recordBodies()).map((record) => [record.outcome, record.remaining]).sort(), [["used", 1], ["used", 2]]);
  await answer(oneLeft);
  assert.deepEqual(await spendProviderReset(request), { left: "used" });
  await answer({ ...oneLeft, credits: [{ ...claude.credits[0], remainingCount: 0 }], redeemableCount: 0 });
  await assert.rejects(spendProviderReset(request), { code: "reset_unavailable" });
  assert.deepEqual(await calls(), [LIST, SPEND, LIST, LIST, SPEND, LIST, LIST]);
});

test("after an outcome nobody heard there is no new automatic attempt, whatever the listing counts", async () => {
  await forgetRecords();
  await answer(grant, { code: 1, out: UNCONFIRMED });
  await assert.rejects(spendProviderReset(request), { code: "reset_unconfirmed" });
  await answer(grant);
  assert.deepEqual(await spendProviderReset(request), { left: "unconfirmed" });
  await answer(oneLeft);
  assert.deepEqual(await spendProviderReset(request), { left: "unconfirmed" });
  assert.deepEqual(await calls(), [LIST, SPEND, LIST, LIST]);
});

test("an attempt that never reported, because its ompweb stopped, leaves the use alone; one under way is waited for", async () => {
  await forgetRecords();
  const path = join(dir, "omp-web", "reset-claims", `${createHash("sha256").update(`anthropic/5/full@${Date.parse("2026-12-25T07:59:00.000Z")}/1`).digest("hex").slice(0, 40)}.json`);
  await mkdir(dirname(path), { recursive: true });
  const stale = { provider: "anthropic", credentialId: 5, creditId: "full", expiresAt: Date.parse("2026-12-25T07:59:00.000Z"), remaining: 1, at: Date.now() - 10 * 60_000, pid: 1 };
  await writeFile(path, JSON.stringify(stale));
  await answer(claude);
  assert.deepEqual(await spendProviderReset(request), { left: "unheard" });
  // The user's click goes through over it.
  assert.equal(await claimProviderReset(request), "Reset applied");
  await writeFile(path, JSON.stringify({ ...stale, at: Date.now() }));
  await assert.rejects(spendProviderReset(request), { code: "reset_in_progress" });
  await assert.rejects(claimProviderReset(request), { code: "reset_in_progress" });
  await writeFile(path, "");
  assert.deepEqual(await spendProviderReset(request), { left: "unheard" });
  assert.deepEqual(await calls(), [LIST, LIST, SPEND, LIST, LIST, LIST]);
});

test("a record of an attempt whose ompweb stopped blocks later automatic attempts, whatever the use count", async () => {
  await forgetRecords();
  const path = join(dir, "omp-web", "reset-claims", `${createHash("sha256").update(`anthropic/5/full@${Date.parse("2026-12-25T07:59:00.000Z")}/2`).digest("hex").slice(0, 40)}.json`);
  await mkdir(dirname(path), { recursive: true });
  // Stopped right after omp spent one use of a two-use grant: two uses, no outcome; the listing counts one now.
  await writeFile(path, JSON.stringify({ provider: "anthropic", credentialId: 5, creditId: "full", expiresAt: Date.parse("2026-12-25T07:59:00.000Z"), remaining: 2, at: Date.now() - 10 * 60_000, pid: 1 }));
  await answer(oneLeft);
  assert.deepEqual(await spendProviderReset(request), { left: "unheard" });
  await answer(grant);
  assert.deepEqual(await spendProviderReset(request), { left: "unheard" });
  assert.deepEqual(await calls(), [LIST, LIST]);
});

test("an automatic attempt starts only with two to ten minutes left, as the live listing has it right before the spend; the user's click has no such limit", async () => {
  await forgetRecords();
  const guard = { minLeftMs: 2 * 60_000, maxLeftMs: 10 * 60_000 };
  const inMs = (ms) => new Date(Date.now() + ms).toISOString();
  const listing = (ms) => ({ ...claude, credits: [{ ...claude.credits[0], expiresAt: inMs(ms) }] });
  await answer(listing(90_000));
  await assert.rejects(spendProviderReset(request, guard), { code: "reset_changed", message: "The reset has less than 2 minutes left, so nothing was spent." });
  await answer(listing(11 * 60_000));
  await assert.rejects(spendProviderReset(request, guard), { code: "reset_changed", message: "The reset does not expire within 10 minutes after all, so nothing was spent." });
  await answer(listing(2 * 60_000 + 5_000));
  assert.deepEqual(await spendProviderReset(request, guard), { spent: "Reset applied" });
  await answer(listing(90_000));
  assert.equal(await claimProviderReset(request), "Reset applied");
  assert.equal((await records()).length, 2);
  assert.deepEqual(await calls(), [LIST, LIST, LIST, SPEND, LIST, SPEND]);
});

const codex = { provider: "openai-codex", credentialId: 2 };
const CODEX_LIST = "usage reset --json --provider openai-codex";
const CODEX_SPEND = "usage reset openai-codex/2";
const inDays = (days) => new Date(Date.now() + days * 86_400_000).toISOString();
const soon = { id: "RateLimitResetCredit_soon", title: "One free rate limit reset", status: "available", expiresAt: inDays(9) };
const later = { id: "RateLimitResetCredit_later", title: "One free rate limit reset", status: "available", expiresAt: inDays(20) };
const codexAccount = { availableCount: 2, redeemableCount: 2, credits: [later, soon] };

test("Codex names no credit: a claim names the one that expires first by its expiry, checked against the live listing", async () => {
  await forgetRecords();
  const target = { ...codex, creditId: soonestCreditId(Date.parse(soon.expiresAt)) };
  await answer(codexAccount, undefined, codex);
  assert.equal(await claimProviderReset(target), "Reset applied");
  // Not offered any more (spent by hand meanwhile): nothing is spent on the strength of the old date.
  await answer({ ...codexAccount, credits: [later] }, undefined, codex);
  await assert.rejects(claimProviderReset(target), { code: "reset_gone" });
  // Another credit now expires first: omp would spend that one.
  await answer({ ...codexAccount, credits: [{ ...later, expiresAt: inDays(1) }, soon] }, undefined, codex);
  await assert.rejects(claimProviderReset(target), { code: "reset_changed" });
  // A credit without a date is nothing to spend by itself.
  await answer({ ...codexAccount, credits: [{ ...soon, expiresAt: undefined }, later] }, undefined, codex);
  await assert.rejects(claimProviderReset(target), { code: "reset_gone" });
  // What the user's click names (nothing) spends the one that expires first.
  await answer(codexAccount, undefined, codex);
  assert.equal(await claimProviderReset(codex), "Reset applied");
  const [record] = (await recordBodies()).filter((body) => body.creditId === undefined);
  assert.deepEqual([record.outcome, record.creditId, record.expiresAt], ["used", undefined, Date.parse(soon.expiresAt)]);
  assert.deepEqual(await calls(), [CODEX_LIST, CODEX_SPEND, CODEX_LIST, CODEX_LIST, CODEX_LIST, CODEX_LIST, CODEX_SPEND]);
});

test("Codex credits that expire together are used one after the other", async () => {
  await forgetRecords();
  const twin = { ...soon, id: "RateLimitResetCredit_twin" };
  const target = { ...codex, creditId: soonestCreditId(Date.parse(soon.expiresAt)) };
  await answer({ ...codexAccount, availableCount: 3, credits: [later, soon, twin] }, undefined, codex);
  assert.deepEqual(await spendProviderReset(target), { spent: "Reset applied" });
  // One fewer credit at that date: the second one is tried.
  await answer({ ...codexAccount, availableCount: 2, credits: [later, twin] }, undefined, codex);
  assert.deepEqual(await spendProviderReset(target), { spent: "Reset applied" });
  // None left at that date: nothing more is spent.
  await answer({ ...codexAccount, availableCount: 1, credits: [later] }, undefined, codex);
  await assert.rejects(spendProviderReset(target), { code: "reset_gone" });
  assert.deepEqual(await calls(), [CODEX_LIST, CODEX_SPEND, CODEX_LIST, CODEX_SPEND, CODEX_LIST]);
});

const zaiRows = {
  fiveHourResets: [
    { recordId: 15, grantType: "GLOBAL", expireTime: "2027-01-03 23:59:59", available: true },
    { recordId: 8, grantType: "GLOBAL", expireTime: "2026-12-22 23:59:59", available: false },
  ],
  weekResets: [{ recordId: 21, grantType: "GLOBAL", expireTime: "2027-01-09 23:59:59", available: true }],
};
/** Answers Z.AI's list and use calls; returns the requests it saw. */
function answerZai(t, use, data = zaiRows) {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    seen.push({ path: String(url).split("/").pop(), key: init.headers.authorization, body: init.body && JSON.parse(init.body) });
    return init.method === "POST" ? use() : Response.json({ code: 200, success: true, data });
  });
  return seen;
}

test("a GLM plan's unused resets show by kind, only when one Z.AI account is stored", async (t) => {
  const seen = answerZai(t);
  const report = (credentialId) => ({ provider: "zai", metadata: { credentialId }, limits: [{ scope: { windowId: "5h" }, amount: { usedFraction: 0.4 }, window: {} }] });
  await writeFile(join(dir, "answer.json"), JSON.stringify({ reports: [report(1)] }));
  const { reports } = await getProviderUsage({}, true);
  assert.deepEqual(reports[0].resets, [
    { available: 1, claimable: 1, credentialId: 1, creditId: "FIVE_HOUR:15", title: "5-hour limit reset", clears: ["5h"], expiresAt: Date.parse("2027-01-03T15:59:59Z"), nextExpiresAt: Date.parse("2027-01-03T15:59:59Z") },
    { available: 1, claimable: 1, credentialId: 1, creditId: "WEEK:21", title: "Weekly limit reset", clears: ["5h", "7d"], expiresAt: Date.parse("2027-01-09T15:59:59Z"), nextExpiresAt: Date.parse("2027-01-09T15:59:59Z") },
  ]);
  assert.deepEqual(seen, [{ path: "list?targetType=PERSONAL", key: "Bearer plan-key", body: undefined }]);
  await writeFile(join(dir, "answer.json"), JSON.stringify({ reports: [report(1), report(2)] }));
  assert.ok((await getProviderUsage({}, true)).reports.every((row) => row.resets === undefined));
});

test("GLM limits still show when the resets cannot be read", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
  t.mock.method(console, "warn", () => {});
  await writeFile(join(dir, "answer.json"), JSON.stringify({ reports: [{ provider: "zai", metadata: {}, limits: [{ scope: { windowId: "5h" }, amount: { usedFraction: 0.4 }, window: {} }] }] }));
  const { reports } = await getProviderUsage({}, true);
  assert.equal(reports[0].fiveHour.percent, 40);
  assert.equal(reports[0].resets, undefined);
});

const glm = { provider: "zai", credentialId: 1, creditId: "FIVE_HOUR:15" };

test("a GLM claim spends the kind that was confirmed", async (t) => {
  const seen = answerZai(t, () => Response.json({ code: 200, success: true }));
  assert.equal(await claimProviderReset(glm), "5-hour limit reset");
  const { requestId, ...body } = seen[1].body;
  assert.ok(requestId);
  assert.deepEqual([seen.length, seen[1].path, body], [2, "use", { targetType: "PERSONAL", resetType: "FIVE_HOUR", recordId: 15, grantType: "GLOBAL" }]);
});

test("a GLM claim spends nothing when the reset is gone or changed", async (t) => {
  const seen = answerZai(t, () => assert.fail("spent"));
  await assert.rejects(claimProviderReset({ ...glm, creditId: "FIVE_HOUR:8" }), { code: "reset_gone" });
  t.mock.restoreAll();
  answerZai(t, () => assert.fail("spent"), { fiveHourResets: [], weekResets: [] });
  await assert.rejects(claimProviderReset(glm), { code: "reset_gone" });
  assert.equal(seen.length, 1);
});

test("a refused GLM claim is told apart from one whose outcome is unknown", async (t) => {
  answerZai(t, () => Response.json({ code: 500, success: false, msg: "Not allowed" }));
  await assert.rejects(claimProviderReset(glm), { code: "reset_refused", message: "Z.AI: Not allowed" });
  t.mock.restoreAll();
  answerZai(t, () => new Response("<html>bad gateway</html>", { status: 502 }));
  await assert.rejects(claimProviderReset(glm), { code: "reset_unconfirmed" });
});

test("records two days old are swept, with a leftover from writing one; newer ones stay", async () => {
  await forgetRecords();
  const folder = join(dir, "omp-web", "reset-claims");
  await mkdir(folder, { recursive: true });
  const files = [join(folder, "old.json"), join(folder, "fresh.json"), join(folder, "fresh.json.4242.tmp"), join(folder, "leftover.tmp")];
  for (const file of files) await writeFile(file, "{}");
  const now = Date.now();
  const threeDaysAgo = new Date(now - 3 * 86_400_000);
  await utimes(files[0], threeDaysAgo, threeDaysAgo);
  await utimes(files[3], threeDaysAgo, threeDaysAgo);
  sweepResetRecords(now);
  assert.deepEqual((await records()).sort(), ["fresh.json", "fresh.json.4242.tmp"]);
  // Without a records folder yet there is nothing to sweep.
  await forgetRecords();
  sweepResetRecords(now);
  assert.deepEqual(await records(), []);
});
