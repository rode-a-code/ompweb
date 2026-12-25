// "Use saved resets before they expire" (web setting `autoUseExpiringResets`): spends a saved limit reset that would
// expire unused, on any account and however little the limits are used. A server timer, so it needs no browser and no
// omp session; every look plans from the clock and the agent dir, so it picks up again after a restart or a sleep.
import type { NotificationEvent } from "./notification-events";
import { publishNotification } from "./notification-hub";
import type { ProviderUsageSnapshot } from "./provider-usage-types";
import { getProviderUsage } from "./provider-usage";
import {
  RESET_PROVIDERS, ResetClaimError, resetSpent, soonestCreditId, spendProviderReset, sweepResetRecords, takeToldRecord,
  type ResetClaim, type ResetGuard, type ResetOutcome, type ResetUse,
} from "./provider-resets";
import { readAutoUseExpiringResetsFromDisk } from "./web-settings";

/** A reset this close to its expiry is used rather than lost … */
export const EXPIRING_MS = 10 * 60_000;
/**
 * … but no closer than this. omp spends whichever reset the provider offers next, and only its expiry date tells the
 * one about to expire from another: a listing and a spend take up to two minutes, and it must still be there when omp looks.
 */
export const LAST_CHANCE_MS = 2 * 60_000;
const GUARD: ResetGuard = { minLeftMs: LAST_CHANCE_MS, maxLeftMs: EXPIRING_MS };
/** Usage is read this often, to learn when the saved resets expire: a failed read a minute or two before a reset's window must not cost it. */
const READ_EVERY_MS = 5 * 60_000;
/** How often the timer looks. A look spends only what is in its window and reads usage only when that is due. */
export const LOOK_EVERY_MS = 60_000;
/** A restart may land in a reset's last ten minutes: the first look comes soon. */
const FIRST_LOOK_MS = 20_000;

const TOO_LATE = `It had less than ${LAST_CHANCE_MS / 60_000} minutes left when it was seen.`;
const UNHEARD = "An earlier attempt on it never reported its result, so it was not tried again.";

export interface ExpiringResetDeps {
  now: () => number;
  /** Read from disk each time: the other ompweb on this agent dir may have switched it. */
  enabled: () => boolean;
  /** The cached usage reader. */
  usage: () => Promise<ProviderUsageSnapshot>;
  /** Lists the account's resets and spends the named one, when it still meets the guard right before the spend. */
  claim: (request: ResetClaim, guard: ResetGuard) => Promise<ResetOutcome>;
  notify: (event: NotificationEvent) => void;
  log: (message: string) => void;
}

/** One saved reset as the listing names it: what omp spends next for an account, and when that one expires. */
interface Credit {
  provider: string;
  credentialId: number;
  creditId: string;
  /** Undefined when the provider names no date for it; nothing is spent then. */
  expiresAt?: number;
  /** The account as the usage panel labels it. */
  account: { accountLabel: string } | { accountIndex: number };
  /** The limits it clears, as short names ("5h", "7d"). */
  clears: string[];
}

/** A reset that can be spent and has a date. */
type ExpiringCredit = Credit & { expiresAt: number };
const dated = (credit: Credit): credit is ExpiringCredit => credit.expiresAt !== undefined;

const creditKey = ({ provider, credentialId, creditId }: Credit) => `${provider}/${credentialId}/${creditId}`;

/** Every saved reset the listing names, for the accounts a reset can be spent for. */
function credits(snapshot: ProviderUsageSnapshot): Credit[] {
  const found = new Map<string, Credit>();
  snapshot.reports.forEach((report, index) => {
    if (!RESET_PROVIDERS.has(report.provider)) return;
    for (const resets of report.resets ?? []) {
      if (resets.credentialId === undefined) continue;
      // Codex names no credit: omp spends the one that expires first, so that date is its name.
      const creditId = resets.creditId
        ?? (report.provider === "openai-codex" && resets.expiresAt !== undefined ? soonestCreditId(resets.expiresAt) : undefined);
      if (!creditId) continue;
      const credit: Credit = {
        provider: report.provider,
        credentialId: resets.credentialId,
        creditId,
        expiresAt: resets.creditId ? resets.nextExpiresAt : resets.expiresAt,
        ...(report.accountLabel ? { account: { accountLabel: report.accountLabel } } : { account: { accountIndex: report.accountIndex ?? index + 1 } }),
        clears: resets.clears,
      };
      found.set(creditKey(credit), credit);
    }
  });
  return [...found.values()];
}

export class ExpiringResets {
  private running: Promise<void> | undefined;
  private snapshot: ProviderUsageSnapshot | undefined;
  private readAt = 0;
  /** Resets not spent so far, each told once if they expire that way. */
  private readonly refused = new Map<string, { credit: ExpiringCredit; reason: string }>();

  constructor(private readonly deps: ExpiringResetDeps) {}

  /** One look. A look already under way is shared, not queued behind. */
  tick(): Promise<void> {
    return (this.running ??= this.look().finally(() => {
      this.running = undefined;
    }));
  }

  private async look(): Promise<void> {
    const { deps } = this;
    if (this.off()) return;
    let now = deps.now();
    if (!this.snapshot || now - this.readAt >= READ_EVERY_MS) {
      try {
        this.snapshot = await deps.usage();
        this.readAt = deps.now();
      } catch (error) {
        // Looked at again in a minute: a reset's window is only ten minutes long.
        deps.log(`[expiring-resets] usage could not be read: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      sweepResetRecords(deps.now());
    }
    now = deps.now();
    // Told once at its expiry, whichever listing is current then: an expired reset has left it too.
    for (const [key, failure] of this.refused) {
      if (now >= failure.credit.expiresAt) {
        this.refused.delete(key);
        this.expired(failure.credit, failure.reason);
      }
    }
    for (const credit of credits(this.snapshot)) {
      if (!dated(credit)) continue;
      const left = credit.expiresAt - now;
      if (left <= 0 || left > EXPIRING_MS) continue;
      if (this.off()) return;
      const key = creditKey(credit);
      const use: ResetUse = { provider: credit.provider, credentialId: credit.credentialId, creditId: credit.creditId, expiresAt: credit.expiresAt };
      if (left < LAST_CHANCE_MS) {
        // Too late to be sure which reset omp would spend: told at its expiry, like a reset that was refused, unless it was used after all.
        if (!this.refused.has(key) && !resetSpent(use)) this.refused.set(key, { credit, reason: TOO_LATE });
        continue;
      }
      let outcome: ResetOutcome;
      try {
        outcome = await deps.claim({ provider: credit.provider, credentialId: credit.credentialId, creditId: credit.creditId }, GUARD);
      } catch (error) {
        this.failed(credit, error);
        continue;
      }
      this.refused.delete(key);
      if ("spent" in outcome) {
        // The listing changed: read it again with the next look.
        this.snapshot = undefined;
        this.tell(credit, { clears: credit.clears }, `used a saved reset before it expired (${credit.clears.join(", ")}): ${outcome.spent}`);
      } else if (outcome.left === "unheard") {
        this.refused.set(key, { credit, reason: UNHEARD });
      }
    }
  }

  /** The switch is off: forget what was seen. True when it is. */
  private off(): boolean {
    if (this.deps.enabled()) return false;
    this.snapshot = undefined;
    this.refused.clear();
    return true;
  }

  /** An attempt that ended without a reset spent for sure. */
  private failed(credit: ExpiringCredit, error: unknown): void {
    const code = error instanceof ResetClaimError ? error.code : "reset_unconfirmed";
    const reason = error instanceof Error ? error.message : String(error);
    const key = creditKey(credit);
    // Held by the other server, or the records are unreadable: looked at again in a minute.
    if (code === "reset_in_progress" || code === "reset_record_failed") return;
    // No longer offered: used after all, so there is nothing to tell. The listing is read again to drop it.
    if (code === "reset_gone") {
      this.refused.delete(key);
      this.snapshot = undefined;
      return;
    }
    if (code === "reset_unconfirmed") {
      this.refused.delete(key);
      this.tell(credit, { reason }, `a saved reset that was about to expire got no sure answer: ${reason}`);
    } else if (this.deps.now() < credit.expiresAt) {
      // Spent nothing: tried again in a minute, and told at its expiry if it never works.
      this.refused.set(key, { credit, reason });
    } else {
      this.refused.delete(key);
      this.expired(credit, reason);
    }
  }

  /** Tells once that a reset expired unused, unless an attempt spent it after all: the first server here takes its record. */
  private expired(credit: ExpiringCredit, reason: string): void {
    const use: ResetUse = { provider: credit.provider, credentialId: credit.credentialId, creditId: credit.creditId, expiresAt: credit.expiresAt };
    if (!resetSpent(use) && takeToldRecord(use)) this.tell(credit, { reason }, `a saved reset that was about to expire could not be used: ${reason}`);
  }

  /** Tells the user through the notification list, and the log. */
  private tell(credit: Credit, outcome: { clears: string[] } | { reason: string }, what: string): void {
    const who = "accountLabel" in credit.account ? credit.account.accountLabel : `account ${credit.account.accountIndex}`;
    this.deps.log(`[expiring-resets] ${what} for ${credit.provider} ${who}`);
    this.deps.notify({
      type: "resetUsed", sessionId: "", sessionName: null,
      reset: { provider: credit.provider, ...credit.account, ...outcome },
    });
  }
}

const DEPS: ExpiringResetDeps = {
  now: Date.now,
  enabled: readAutoUseExpiringResetsFromDisk,
  usage: () => getProviderUsage(),
  claim: spendProviderReset,
  notify: publishNotification,
  log: (message) => console.log(message),
};

/**
 * The timer around one scheduler: it looks every minute, so a read that failed or a reset that keeps being refused is
 * never left waiting, and it does not keep the process alive.
 */
export function expiringResetsTimer(deps: ExpiringResetDeps, timing: { firstLookMs: number; lookEveryMs: number } = { firstLookMs: FIRST_LOOK_MS, lookEveryMs: LOOK_EVERY_MS }) {
  const resets = new ExpiringResets(deps);
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  const schedule = (delay: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void check(), delay);
    timer.unref?.();
  };
  /** One look now: the timer's, or Settings' when the switch is turned on. A running timer looks again afterwards. */
  const check = async () => {
    try {
      await resets.tick();
    } catch (error) {
      deps.log(`[expiring-resets] check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (running) schedule(timing.lookEveryMs);
  };
  return {
    /** Never throws. */
    check,
    start() {
      if (running) return;
      running = true;
      schedule(timing.firstLookMs);
    },
    stop() {
      running = false;
      clearTimeout(timer);
    },
  };
}

const timer = expiringResetsTimer(DEPS);
export const checkExpiringResets = timer.check;
export function startExpiringResets(): void {
  timer.start();
}
