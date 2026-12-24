import { execFile } from "child_process";
import { OMP_NOT_FOUND, resolveOmpBin, wrapWindowsScript } from "./omp/omp-cli";
import { createChildProcessEnvironment } from "./project-command-env";
import { dropProviderUsageCache } from "./provider-usage";
import { savedResets } from "./provider-saved-resets";
import { isRecord } from "./type-guards";
import { listZaiResets, spendZaiReset, ZaiResetRefused, zaiSavedResets } from "./zai-resets";

const LIST_TIMEOUT_MS = 30_000;
/** omp bounds the provider's answer itself; past this the claim's outcome is unknown. */
const CLAIM_TIMEOUT_MS = 90_000;

/** Providers a saved reset can be spent for: through omp, and for Z.AI directly. */
export const RESET_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai-codex", "stencil", "zai"]);

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

export interface ResetClaim {
  provider: string;
  credentialId: number;
  /** The reset the user confirmed; omitted when the provider names none. */
  creditId?: string;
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
  return new Promise((resolve) => {
    execFile(target.file, target.args, {
      timeout, maxBuffer: 1024 * 1024, windowsHide: true,
      env: createChildProcessEnvironment({ FORCE_COLOR: "0", NO_COLOR: "1" }),
    }, (error, stdout, stderr) => {
      resolve({ ok: !error, exited: !error || typeof error.code === "number", stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

async function claimZai({ credentialId, creditId }: ResetClaim): Promise<string> {
  const live = await listZaiResets().catch(() => {
    throw new ResetClaimError("Z.AI did not list this plan's resets, so nothing was spent. Try again in a few minutes.", "reset_list_failed", 502);
  });
  if (live.length === 0) throw new ResetClaimError("This plan has no saved reset to use right now. Nothing was spent.", "reset_unavailable", 409);
  const reset = live.find(({ id }) => id === creditId);
  if (!reset || !zaiSavedResets(live, credentialId).some((next) => next.creditId === creditId)) {
    throw new ResetClaimError("Z.AI now offers a different reset, so nothing was spent. Check it and claim again.", "reset_changed", 409);
  }
  try {
    return await spendZaiReset(reset);
  } catch (error) {
    if (error instanceof ZaiResetRefused) throw new ResetClaimError(error.message, "reset_refused", 409);
    throw new ResetClaimError("Z.AI did not report the result. The reset may have been used: check the usage before trying again.", "reset_unconfirmed", 502);
  } finally {
    dropProviderUsageCache();
  }
}

async function claim({ provider, credentialId, creditId }: ResetClaim): Promise<string> {
  // omp spends whichever reset the provider offers next, so check that it is still the one the user confirmed.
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
  const live = savedResets(provider, account, credentialId);
  if (!live || live.claimable < 1) {
    throw new ResetClaimError(live?.reason ?? "This account has no saved reset to use right now. Nothing was spent.", "reset_unavailable", 409);
  }
  if (live.creditId !== creditId) {
    throw new ResetClaimError("The provider now offers a different reset, so nothing was spent. Check it and claim again.", "reset_changed", 409);
  }
  const spent = await runOmp(["usage", "reset", `${provider}/${credentialId}`], CLAIM_TIMEOUT_MS);
  dropProviderUsageCache();
  if (spent.ok) return spent.stdout;
  if (!spent.exited) {
    throw new ResetClaimError("omp stopped before it reported the result. The reset may have been used: check the usage before trying again.", "reset_unconfirmed", 502);
  }
  throw new ResetClaimError(spent.stderr || "omp did not use the reset.", "reset_refused", 409);
}

const claiming = new Set<string>();

/** Spend one saved reset of a stored account, once it is confirmed to be the one the user saw. Returns omp's summary. */
export async function claimProviderReset(request: ResetClaim): Promise<string> {
  const key = `${request.provider}/${request.credentialId}`;
  if (claiming.has(key)) throw new ResetClaimError("A reset for this account is already being used.", "reset_in_progress", 409);
  claiming.add(key);
  try {
    return await (request.provider === "zai" ? claimZai(request) : claim(request));
  } finally {
    claiming.delete(key);
  }
}
