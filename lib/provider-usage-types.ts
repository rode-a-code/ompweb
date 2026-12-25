export type ProviderUsageWindowId = "5h" | "7d" | "monthly";

export interface ProviderUsageWindow {
  percent: number;
  resetMinutes?: number;
  resetHours?: number;
  /** When it resets (epoch ms), for the windows counted in hours. */
  resetsAt?: number;
}

/** Limit resets the provider granted an account to spend when it likes (Claude, Codex, omp pass, GLM). */
export interface ProviderSavedResets {
  /** Resets the account holds, usable now or not. */
  available: number;
  /** How many of them can be spent now. */
  claimable: number;
  /** omp's number for the stored login, which a claim names; absent when omp did not report it. */
  credentialId?: number;
  /** The reset the provider spends next. */
  creditId?: string;
  title?: string;
  /** The limits that reset clears, as short names ("5h", "7d", "7d fable"). */
  clears: string[];
  /** When the soonest one expires (epoch ms). */
  expiresAt?: number;
  /** When the reset spent next expires (epoch ms); absent when the provider names no date for it. */
  nextExpiresAt?: number;
  /** Why none can be spent now, in omp's words. */
  reason?: string;
}

export interface ProviderUsageReport {
  provider: string;
  accountLabel?: string;
  accountIndex?: number;
  plan?: string;
  modelId?: string;
  tier?: string;
  /**
   * Human bucket name for providers whose quotas split by backend counter
   * rather than by model/tier — currently Antigravity ("Gemini",
   * "Claude & GPT (shared)", "Anthropic", "OpenAI"). Anthropic's Fable
   * bucket is carried by `tier` instead and needs no bucket.
   */
  bucket?: string;
  noLimits?: boolean;
  fiveHour?: ProviderUsageWindow;
  sevenDay?: ProviderUsageWindow;
  monthly?: ProviderUsageWindow;
  /** One entry per kind of reset that is spent by itself. On the account's first row only: they belong to the account,
   * not to one of its limits. */
  resets?: ProviderSavedResets[];
}

export interface ProviderUsageSnapshot {
  generatedAt: number | null;
  reports: ProviderUsageReport[];
}

export interface ProviderUsageContext {
  provider: string;
  modelId: string;
}
