import type { ProviderSavedResets } from "./provider-usage-types";
import { asNumber, isRecord } from "./type-guards";

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

/** "anthropic:7d:fable" as "7d fable"; undefined for a limit id no usage row shows. */
function limitName(id: unknown): string | undefined {
  return typeof id === "string" ? /^[a-z-]+:(\d+[a-z]+(?::[a-z0-9-]+)?)$/.exec(id)?.[1].replace(":", " ") : undefined;
}

/**
 * An account's saved resets from omp's JSON: a usage report's `resetCredits` or a row of `omp usage reset --json`.
 * Undefined when it holds none.
 */
export function savedResets(provider: string, raw: unknown, credentialId: unknown, now = Date.now()): ProviderSavedResets | undefined {
  if (!isRecord(raw)) return undefined;
  const available = Math.trunc(asNumber(raw.availableCount) ?? 0);
  if (available <= 0) return undefined;
  const credits = Array.isArray(raw.credits) ? raw.credits.filter(isRecord) : [];
  const creditId = text(raw.nextCreditId);
  const next = creditId ? credits.find((credit) => credit.id === creditId) : credits.find((credit) => credit.usable !== false) ?? credits[0];
  // Claude names the one grant it lets go next; without the name there is nothing safe to spend.
  const claimable = provider === "anthropic" && !creditId ? 0 : Math.max(0, Math.trunc(asNumber(raw.redeemableCount) ?? available));
  const expiries = credits.filter((credit) => credit.remainingCount !== 0 && credit.status !== "redeemed")
    .map((credit) => Date.parse(text(credit.expiresAt) ?? "")).filter((at) => at > now);
  const title = text(next?.title);
  const nextExpiresAt = Date.parse(text(next?.expiresAt) ?? "");
  const reason = text(raw.unavailableReason) ?? text(raw.reason);
  return {
    available,
    claimable,
    ...(Number.isSafeInteger(credentialId) ? { credentialId: credentialId as number } : {}),
    ...(creditId ? { creditId } : {}),
    ...(title ? { title } : {}),
    clears: Array.isArray(next?.clears) ? next.clears.flatMap((id) => limitName(id) ?? []) : [],
    ...(expiries.length > 0 ? { expiresAt: Math.min(...expiries) } : {}),
    ...(Number.isFinite(nextExpiresAt) ? { nextExpiresAt } : {}),
    ...(claimable === 0 && reason ? { reason } : {}),
  };
}
