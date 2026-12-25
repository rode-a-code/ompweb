import { execFile } from "child_process";
import { createHash } from "crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "fs";
import { dirname, join } from "path";
import { OMP_NOT_FOUND, resolveOmpBin, wrapWindowsScript } from "./omp/omp-cli";
import { getAgentDir } from "./omp/paths";
import { createChildProcessEnvironment } from "./project-command-env";
import { dropProviderUsageCache } from "./provider-usage";
import { savedResets } from "./provider-saved-resets";
import { asNumber, isRecord } from "./type-guards";
import { listZaiResets, spendZaiReset, ZaiResetRefused, zaiSavedResets, type ZaiReset } from "./zai-resets";

const LIST_TIMEOUT_MS = 30_000;
/** omp bounds the provider's answer itself; past this the claim's outcome is unknown. */
const CLAIM_TIMEOUT_MS = 90_000;

/** Providers a saved reset can be spent for: through omp, and for Z.AI directly. */
export const RESET_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai-codex", "stencil", "zai"]);
const CODEX = "openai-codex";

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

export interface ResetClaim {
  provider: string;
  credentialId: number;
  /**
   * The reset to spend: the id the provider gives it, or for Codex, which names none, `soonest:<epoch ms>`, the expiry
   * of the credit omp spends first (it spends the one that expires first). Omitted when the user's listing names none.
   */
  creditId?: string;
}

/** What an automatic attempt demands of the reset it names, checked against the live listing right before the spend. */
export interface ResetGuard {
  minLeftMs: number;
  maxLeftMs: number;
}

/** A claim that was not carried out, or (`reset_unconfirmed`) whose outcome nobody heard. */
export class ResetClaimError extends Error {
  constructor(message: string, readonly code: string, readonly status: number) {
    super(message);
  }
}

type OmpResult = { ok: boolean; exited: boolean; stdout: string; stderr: string };

function runOmp(args: string[], timeout: number): Promise<OmpResult> {
  const bin = resolveOmpBin();
  if (!bin) throw new ResetClaimError(OMP_NOT_FOUND, "omp_not_found", 503);
  const target = wrapWindowsScript(bin, args);
  const { promise, resolve } = Promise.withResolvers<OmpResult>();
  execFile(target.file, target.args, {
    timeout, maxBuffer: 1024 * 1024, windowsHide: true,
    env: createChildProcessEnvironment({ FORCE_COLOR: "0", NO_COLOR: "1" }),
  }, (error, stdout, stderr) => {
    resolve({ ok: !error, exited: !error || typeof error.code === "number", stdout: stdout.trim(), stderr: stderr.trim() });
  });
  return promise;
}

/** Codex names no credit: omp spends the one that expires first, so its expiry date is how a claim names it. */
export const soonestCreditId = (expiresAt: number) => `soonest:${expiresAt}`;

/** What the live listing says of the reset a claim names. */
export interface ListedReset {
  /** Uses the credit has left, when the provider counts them: one record each. */
  remaining?: number;
  /** When it expires, when the provider says. */
  expiresAt?: number;
  /** The GLM reset itself, which Z.AI's own API spends by record. */
  glm?: ZaiReset;
}

/**
 * The credit omp spends when a Codex account is named without one (omp's `pickSoonestExpiringCredit`): the available
 * one that expires first. Undefined when none of them has a date, which is nothing to spend by itself.
 */
function soonestCodex(account: Record<string, unknown>): number | undefined {
  let soonest = Number.POSITIVE_INFINITY;
  for (const credit of Array.isArray(account.credits) ? account.credits.filter(isRecord) : []) {
    const at = text(credit.expiresAt);
    if ((credit.status ?? "available") !== "available" || at === undefined) continue;
    const expiry = Date.parse(at);
    if (expiry < soonest) soonest = expiry;
  }
  return Number.isFinite(soonest) ? soonest : undefined;
}

/** Codex credits are one use each and omp does not name them: the uses of the one omp spends first are how many available credits expire with it. */
function codexUses(account: Record<string, unknown>, expiresAt: number): number {
  return (Array.isArray(account.credits) ? account.credits.filter(isRecord) : []).filter((credit) => (credit.status ?? "available") === "available" && Date.parse(text(credit.expiresAt) ?? "") === expiresAt).length;
}

/** Lists the account's resets live and checks that the named one is still the one the provider spends next. */
async function listOmp({ provider, credentialId, creditId }: ResetClaim): Promise<ListedReset> {
  const listed = await runOmp(["usage", "reset", "--json", "--provider", provider], LIST_TIMEOUT_MS);
  let accounts: unknown;
  try {
    const parsed: unknown = JSON.parse(listed.stdout);
    accounts = isRecord(parsed) ? parsed.accounts : undefined;
  } catch {
    accounts = undefined;
  }
  const account = Array.isArray(accounts) ? accounts.find((row) => isRecord(row) && row.provider === provider && row.credentialId === credentialId) : undefined;
  if (!listed.ok || !isRecord(account) || text(account.error)) {
    throw new ResetClaimError("The provider did not list this account's saved resets, so nothing was spent. Try again in a few minutes.", "reset_list_failed", 502);
  }
  // omp spends whichever reset the provider offers next, so it must still be the one the claim names.
  const codex = provider === CODEX;
  const soonest = codex ? soonestCodex(account) : undefined;
  const expected = Number(/^soonest:(\d+)$/.exec(creditId ?? "")?.[1]);
  const credits = Array.isArray(account.credits) ? account.credits.filter(isRecord) : [];
  const named = credits.find((credit) => (codex ? Date.parse(text(credit.expiresAt) ?? "") === expected : credit.id === creditId));
  const live = savedResets(provider, account, credentialId);
  if (creditId && (!live || (credits.length > 0 && !named))) throw new ResetClaimError("The provider no longer offers this reset, so nothing was spent.", "reset_gone", 409);
  if (!live || live.claimable < 1) {
    throw new ResetClaimError(live?.reason ?? "This account has no saved reset to use right now. Nothing was spent.", "reset_unavailable", 409);
  }
  const offered = codex ? (soonest === undefined ? undefined : soonestCreditId(soonest)) : live.creditId;
  if (creditId && offered !== creditId) {
    throw new ResetClaimError("The provider now offers a different reset, so nothing was spent. Check it and claim again.", "reset_changed", 409);
  }
  if (codex && soonest === undefined) return { remaining: asNumber(named?.remainingCount) };
  return { remaining: codex ? codexUses(account, soonest!) : asNumber(named?.remainingCount), expiresAt: codex ? soonest : live.nextExpiresAt };
}

async function listGlm({ credentialId, creditId }: ResetClaim): Promise<ListedReset> {
  const live = await listZaiResets().catch(() => {
    throw new ResetClaimError("Z.AI did not list this plan's resets, so nothing was spent. Try again in a few minutes.", "reset_list_failed", 502);
  });
  const reset = live.find(({ id }) => id === creditId);
  if (!reset) throw new ResetClaimError("This plan has no saved reset to use right now. Nothing was spent.", "reset_gone", 409);
  if (!zaiSavedResets(live, credentialId).some((next) => next.creditId === creditId)) {
    throw new ResetClaimError("Z.AI now offers a different reset, so nothing was spent. Check it and claim again.", "reset_changed", 409);
  }
  return { expiresAt: reset.expiresAt, glm: reset };
}

const listReset = (request: ResetClaim): Promise<ListedReset> => (request.provider === "zai" ? listGlm(request) : listOmp(request));

/**
 * What omp prints when `omp usage reset` failed having spent nothing for certain. Only its own messages count (its
 * `describeRedeemOutcome`, the checks before the spend and its fence, in the coding agent's cli/usage-cli.ts), each
 * matched whole behind the account. Anything else on a failing exit — a crash, `network_error`, `malformed_response`, a
 * 5xx, an outcome nobody knows — may have landed: the request may have reached the provider.
 */
const NOTHING_SPENT = [
  /^that reset was already redeemed\.$/,
  /^no saved resets available to spend(?: — .*)?\.$/,
  /^couldn't load this account's saved resets \(network\/auth\) — nothing was spent, try again\.$/,
  /^nothing to reset right now — your covered limits aren't constrained, so no credit was spent\.$/,
  /^the omp pass plan is not active, so no reset was spent\.$/,
  /^saved resets need an omp login, not an API key — run \/login stencil\.$/,
  /^could not authenticate this account — try \/login\.$/,
  /^the reset offer changed — nothing was spent; reopen \/usage reset\.$/,
  // `reset was not confirmed (${code})`: what the provider refused, and what omp turned down before it asked.
  /^reset was not confirmed \((?:ineligible|cooldown|auth_error|rate_limited|billing_unavailable|unavailable|invalid_credit|invalid_request|invalid_base_url|unknown_program|organization_unavailable|http_(?:40[0-79]|4[1-9]\d))\)(?: — .*)?$/,
  // Nothing was usable when omp looked, and omp's fence against another process's attempt a minute old or less.
  /^saved resets unavailable \(.*\), so nothing was spent\.$/,
  /^no saved resets usable right now(?: \(.*\))?\.$/,
  /^this login stores no account id or email to fence the spend against other omp processes, so nothing was spent\. Run `omp` and use \/login to sign in to it again\.$/,
  /^another omp process spent a saved reset on this account .+ ago, so this one was not spent\. Check `omp usage` before spending another\.$/,
  /^another omp process started spending a saved reset on this account .+ ago, so nothing was spent\. Try again in a minute\.$/,
];

/** The line of omp's failing output that says nothing was spent, when there is one. */
function ompRefusal(output: string): string | undefined {
  for (const raw of output.split("\n")) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "").trim();
    // `${account} (${provider}): ${message}` or `${account} [${provider}]: ${message}`; the first of these ends the account.
    const message = /^.*? \([^()]+\): (.*)$/.exec(line)?.[1] ?? /^.*? \[[^[\]]+\]: (.*)$/.exec(line)?.[1];
    if (message === undefined ? /^Could not find the stored account .+ \([^()]+\)\.$/.test(line) : NOTHING_SPENT.some((pattern) => pattern.test(message))) return line;
  }
  return undefined;
}

async function spendOmp({ provider, credentialId }: ResetClaim): Promise<string> {
  const spent = await runOmp(["usage", "reset", `${provider}/${credentialId}`], CLAIM_TIMEOUT_MS);
  dropProviderUsageCache();
  if (spent.ok) return spent.stdout;
  if (!spent.exited) {
    throw new ResetClaimError("omp stopped before it reported the result. The reset may have been used: check the usage before trying again.", "reset_unconfirmed", 502);
  }
  const refused = ompRefusal(spent.stderr);
  if (refused) throw new ResetClaimError(refused, "reset_refused", 409);
  throw new ResetClaimError(spent.stderr.split("\n")[0] || "omp did not report the result. The reset may have been used: check the usage before trying again.", "reset_unconfirmed", 502);
}

async function spendGlm(reset: ZaiReset): Promise<string> {
  try {
    return await spendZaiReset(reset);
  } catch (error) {
    if (error instanceof ZaiResetRefused) throw new ResetClaimError(error.message, "reset_refused", 409);
    throw new ResetClaimError("Z.AI did not report the result. The reset may have been used: check the usage before trying again.", "reset_unconfirmed", 502);
  } finally {
    dropProviderUsageCache();
  }
}

async function spendReset(request: ResetClaim, listed: ListedReset, guard?: ResetGuard): Promise<string> {
  if (guard) {
    // Checked right before the spend starts: omp spends whichever reset the provider offers next, so the named one must
    // still be the one about to expire, and must have time left to be that when omp looks.
    const left = listed.expiresAt === undefined ? undefined : listed.expiresAt - Date.now();
    if (left === undefined || left > guard.maxLeftMs) {
      throw new ResetClaimError(`The reset does not expire within ${Math.round(guard.maxLeftMs / 60_000)} minutes after all, so nothing was spent.`, "reset_changed", 409);
    }
    if (left < guard.minLeftMs) {
      throw new ResetClaimError(`The reset has less than ${Math.round(guard.minLeftMs / 60_000)} minutes left, so nothing was spent.`, "reset_changed", 409);
    }
  }
  return request.provider === "zai" ? spendGlm(listed.glm!) : spendOmp(request);
}

const claiming = new Set<string>();
const IN_PROGRESS = "A reset for this account is already being used.";

// ---------------------------------------------------------------- one use, one attempt
// Two ompweb servers may share an agent dir (a main and a preview one), and `omp usage reset` spends whichever reset the
// provider offers next. So every attempt on a reset takes the record of the use it is after first, exclusively: of two
// attempts on one use only the one that wrote the record spends, and the other spends nothing instead of a second
// credit. The records outlive the servers, so a restart, or a crash in between, does not spend again either.

/** How long a record without an outcome counts as an attempt under way; no attempt runs longer. */
const ATTEMPT_LIMIT_MS = 5 * 60_000;
/** Records are kept this long: long past their reset's expiry, so that use is never spent again. */
const RECORD_KEEP_MS = 2 * 24 * 60 * 60_000;

/** One use of one reset: what the records are kept for. */
export interface ResetUse extends ResetClaim {
  /** When the reset expires: offered again later, it is another use. */
  expiresAt?: number;
  /** Uses the credit had when the attempt was made. An attempt's record always counts them. */
  remaining?: number;
}

/** A record: an attempt under way (`outcome` absent), how an attempt ended, or (`expired`) that the reset's loss was told. */
interface ResetRecord extends ResetUse {
  at: number;
  pid: number;
  outcome?: "used" | "unconfirmed" | "expired";
}
/** The record of an attempt, which always names its use. */
type AttemptRecord = ResetRecord & { remaining: number };

const recordsDir = () => join(getAgentDir(), "omp-web", "reset-claims");
const resetKey = ({ provider, credentialId, creditId = "", expiresAt }: ResetUse) => `${provider}/${credentialId}/${creditId}${expiresAt === undefined ? "" : `@${expiresAt}`}`;
/** A record's name: a hash of the reset, its use and the account, so that neither can be read from it. */
const recordPath = (use: ResetUse) =>
  join(recordsDir(), `${createHash("sha256").update(`${resetKey(use)}${use.remaining === undefined ? "" : `/${use.remaining}`}`).digest("hex").slice(0, 40)}.json`);

const RECORD_FAILED = "The reset could not be recorded, so nothing was spent. Try again in a few minutes.";

function readRecord(path: string): ResetRecord | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(value) ? (value as unknown as ResetRecord) : undefined;
  } catch {
    return undefined;
  }
}

const underWay = (record: ResetRecord, now: number) => record.outcome === undefined && now - record.at < ATTEMPT_LIMIT_MS;

/** Takes a use's record: "taken" by this caller, else the one there already (undefined when that cannot be read). */
function takeResetRecord(use: ResetUse, now = Date.now()): "taken" | ResetRecord | undefined {
  const path = recordPath(use);
  let fd: number;
  try {
    mkdirSync(dirname(path), { recursive: true });
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new ResetClaimError(RECORD_FAILED, "reset_record_failed", 503);
    return readRecord(path);
  }
  try {
    writeSync(fd, JSON.stringify({ ...use, at: now, pid: process.pid }));
    fsyncSync(fd);
  } catch {
    // Nothing was spent. A leftover empty record counts as an attempt nobody heard, which leaves the reset alone too.
    try { rmSync(path, { force: true }); } catch { /* see above */ }
    throw new ResetClaimError(RECORD_FAILED, "reset_record_failed", 503);
  } finally {
    closeSync(fd);
  }
  return "taken";
}

/** Records how an attempt ended, replacing what was there. The record stays, so that use is never spent again by itself. */
function keepResetRecord(use: ResetUse, outcome: "used" | "unconfirmed" | "expired"): void {
  const path = recordPath(use);
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ ...use, outcome, at: Date.now(), pid: process.pid }));
    renameSync(temp, path);
  } catch (error) {
    // The record written before the attempt is still there, and counts as an attempt nobody heard.
    console.warn(`[provider-resets] could not record the reset's outcome: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Removes the record after a refusal that spent nothing, so the use can be tried again. */
function dropResetRecord(use: ResetUse): void {
  try {
    rmSync(recordPath(use), { force: true });
  } catch (error) {
    // It then counts as an attempt nobody heard: the use is left alone, which costs nothing.
    console.warn(`[provider-resets] could not remove the reset's record: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Every attempt on record for a reset, for whichever of its uses. A records folder that cannot be read is not "none". */
function attemptsOf(reset: ResetUse): AttemptRecord[] {
  let names: string[];
  try {
    names = readdirSync(recordsDir());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new ResetClaimError(RECORD_FAILED, "reset_record_failed", 503);
  }
  const key = resetKey(reset);
  return names.filter((name) => name.endsWith(".json")).flatMap((name) => {
    const record = readRecord(join(recordsDir(), name));
    return record?.remaining !== undefined && resetKey(record) === key ? [record as AttemptRecord] : [];
  });
}

/** Whether an attempt on record spent this reset already, whichever server or user made it. */
export function resetSpent(reset: ResetUse): boolean {
  return attemptsOf(reset).some((record) => record.outcome === "used");
}

/** Whether this is the server to tell that a reset was lost: the first to get here takes its record. */
export function takeToldRecord(reset: ResetUse): boolean {
  try {
    if (takeResetRecord(reset) !== "taken") return false;
    keepResetRecord(reset, "expired");
    return true;
  } catch (error) {
    console.warn(`[provider-resets] could not record the told reset: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export function sweepResetRecords(now = Date.now()): void {
  let names: string[];
  try {
    names = readdirSync(recordsDir());
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(recordsDir(), name);
    try {
      if (now - statSync(path).mtimeMs > RECORD_KEEP_MS) rmSync(path, { force: true });
    } catch {
      // Removed meanwhile, or unreadable: the next sweep looks again.
    }
  }
}

/**
 * How it went: `spent`, or the use was `left` alone because an earlier attempt on this reset spent that use (`used`),
 * or ended without anyone hearing its result (`unconfirmed` when that was told, `unheard` when it was not).
 */
export type ResetOutcome = { spent: string } | { left: "used" | "unconfirmed" | "unheard" };

export interface ResetAttempt {
  /** The live listing, which throws when nothing can be spent. */
  list: () => Promise<ListedReset>;
  /** Spends the reset that listing named. */
  spend: (listed: ListedReset) => Promise<string>;
}

/**
 * `spend` under the record of the use it is after (see above). A refusal that spent nothing removes the record, so the
 * use can be tried again; a spend, or an outcome nobody heard, keeps it. An earlier record means `skip` (an automatic
 * attempt leaves the reset alone) or `proceed` (the user asked for this reset; the live listing still guards it).
 */
export async function claimRecorded(request: ResetClaim, attempt: ResetAttempt, earlier: "proceed"): Promise<{ spent: string }>;
export async function claimRecorded(request: ResetClaim, attempt: ResetAttempt, earlier: "skip"): Promise<ResetOutcome>;
export async function claimRecorded(request: ResetClaim, { list, spend }: ResetAttempt, earlier: "skip" | "proceed"): Promise<ResetOutcome> {
  const listed = await list();
  // A credit whose uses the provider does not count is one use.
  const uses = listed.remaining !== undefined && listed.remaining > 0 ? Math.trunc(listed.remaining) : 1;
  const use: ResetUse = { provider: request.provider, credentialId: request.credentialId, creditId: request.creditId, expiresAt: listed.expiresAt, remaining: uses };
  const records = attemptsOf(use);
  const now = Date.now();
  if (records.some((record) => underWay(record, now))) throw new ResetClaimError(IN_PROGRESS, "reset_in_progress", 409);
  if (earlier === "skip") {
    // Never again after an attempt that ended without the reset being spent: one nobody heard may have spent a use.
    // One attempt a use, so only fewer uses left than the attempts that spent them can be tried again.
    const unheard = records.find((record) => record.outcome !== "used");
    if (unheard) return { left: unheard.outcome === "unconfirmed" ? "unconfirmed" : "unheard" };
    if (records.some((record) => record.remaining <= uses)) return { left: "used" };
  } else if (records.some((record) => record.remaining === uses)) {
    return { spent: await spend(listed) };
  }
  const taken = takeResetRecord(use);
  if (taken !== "taken") {
    if (taken && underWay(taken, now)) throw new ResetClaimError(IN_PROGRESS, "reset_in_progress", 409);
    // Another server got this use first, or left a record nobody can read.
    if (earlier === "skip") return { left: "unheard" };
    return { spent: await spend(listed) };
  }
  try {
    const spent = await spend(listed);
    keepResetRecord(use, "used");
    return { spent };
  } catch (error) {
    if (error instanceof ResetClaimError && error.code !== "reset_unconfirmed") dropResetRecord(use);
    else keepResetRecord(use, "unconfirmed");
    throw error;
  }
}

const attemptFor = (request: ResetClaim, guard?: ResetGuard): ResetAttempt => ({
  list: () => listReset(request),
  spend: (listed) => spendReset(request, listed, guard),
});

/** An automatic attempt: spends the named reset when its use has no record, and nothing over an earlier one. */
export async function spendProviderReset(request: ResetClaim, guard?: ResetGuard): Promise<ResetOutcome> {
  return claimRecorded(request, attemptFor(request, guard), "skip");
}

/** Spend one saved reset of a stored account, once it is confirmed to be the one the user saw. Returns omp's summary. */
export async function claimProviderReset(request: ResetClaim): Promise<string> {
  const key = `${request.provider}/${request.credentialId}`;
  if (claiming.has(key)) throw new ResetClaimError(IN_PROGRESS, "reset_in_progress", 409);
  claiming.add(key);
  try {
    return (await claimRecorded(request, attemptFor(request), "proceed")).spent;
  } finally {
    claiming.delete(key);
  }
}
