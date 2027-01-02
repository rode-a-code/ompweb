import { modelMatchTier, sortModelEntries } from "@/lib/model-order";
import { formatCompactNumber } from "@/lib/format";
import type { ModelCost, ModelVerdict } from "@/lib/prompt-cache";
import type { ModelPrices } from "@/lib/models-cache";

export interface ModelOption {
  provider: string;
  modelId: string;
  name: string;
  /** models.dev release date, `YYYY-MM-DD`; the list is ordered by it (lib/model-order.ts). */
  releaseDate?: string;
  revision?: string;
  /** omp's catalog intelligence score for the model. */
  intelligence?: number;
  /** Artificial Analysis Intelligence Index per thinking level. */
  intelligenceByLevel?: Record<string, number>;
  contextWindow?: number;
  /** omp `identity.class`/`identity.family`: the model's lineage. */
  identity?: { class: string; family?: string };
  /** omp's catalog prices, $ per million tokens, once they are prices. */
  cost?: ModelPrices;
}

export const COMPOSER_MODELS_STORAGE_KEY = "omp-composer-models";

export function readVisibleModelKeys(): Set<string> | null {
  try {
    const value = JSON.parse(localStorage.getItem(COMPOSER_MODELS_STORAGE_KEY) ?? "null");
    return Array.isArray(value) ? new Set(value.filter((item): item is string => typeof item === "string")) : null;
  } catch {
    return null;
  }
}

const optionKey = (option: ModelOption): string => option.modelId;

export function filterModelOptions(options: ModelOption[], query: string, locale: string): ModelOption[] {
  const normalizedQuery = query.trim().toLocaleLowerCase(locale);
  if (!normalizedQuery) return options;
  return options.filter((option) => modelMatchTier(option, normalizedQuery, locale, optionKey) !== null);
}

/**
 * Search results: a match in the model's name or id ranks above one only in
 * the provider's name; within a tier the shared order (newest first), and the
 * current provider wins ties. A blank query keeps the list as it is.
 */
export function searchModelOptions(options: ModelOption[], query: string, locale: string, currentProvider?: string | null): ModelOption[] {
  const matches = filterModelOptions(options, query, locale);
  if (matches === options) return options;
  const normalizedQuery = query.trim().toLocaleLowerCase(locale);
  const tiered = sortModelEntries(matches, { currentProvider, keyOf: optionKey })
    .map((option) => ({ option, tier: modelMatchTier(option, normalizedQuery, locale, optionKey) ?? 1 }));
  // Stable: same-tier hits keep the shared order.
  tiered.sort((a, b) => a.tier - b.tier);
  return tiered.map(({ option }) => option);
}

/** "aa": Artificial Analysis's Intelligence Index; "omp": omp's catalog score for the model. */
export type IntelligenceSource = "aa" | "omp";

export interface ModelIntelligenceValue {
  value: number;
  source: IntelligenceSource;
  /** True only when the score is for the thinking level asked for (always Artificial Analysis). */
  exact: boolean;
}

/** The one score a model has for display: its best Artificial Analysis level, else omp's catalog score for the model. */
export function modelIntelligence(option: Pick<ModelOption, "intelligence" | "intelligenceByLevel"> | undefined): ModelIntelligenceValue | null {
  if (!option) return null;
  let best: number | null = null;
  for (const value of Object.values(option.intelligenceByLevel ?? {})) {
    if (best === null || value > best) best = value;
  }
  if (best !== null) return { value: best, source: "aa", exact: false };
  return option.intelligence !== undefined ? { value: option.intelligence, source: "omp", exact: false } : null;
}

/**
 * What the composer shows beside a thinking level: the Artificial Analysis
 * score of that very level (`exact`), else the model's best Artificial
 * Analysis level, else omp's catalog score for the model. "auto" and an
 * unknown level get the model's score.
 */
export function intelligenceForLevel(option: ModelOption | undefined, level: string | undefined): ModelIntelligenceValue | null {
  const model = modelIntelligence(option);
  if (!model) return null;
  if (model.source !== "aa" || !level || level === "auto") return model;
  const own = option?.intelligenceByLevel?.[level];
  return own !== undefined ? { value: own, source: "aa", exact: true } : model;
}

export function formatTokenCount(tokens: number, locale: string): string {
  return formatCompactNumber(tokens, locale);
}

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** Dollars with cents; anything under a cent says so instead of rounding up to one. */
export function money(amount: number): string {
  return amount < 0.01 ? "<$0.01" : `$${amount.toFixed(2)}`;
}

/** The verdict in words; the base's says whether it is the selected model. Null without one. */
export function verdictText(t: Translate, verdict: ModelVerdict, baseIsSelected: boolean): string | null {
  switch (verdict?.kind) {
    case "base": return t(baseIsSelected ? "promptCache.currentModel" : "promptCache.usedSoFar");
    case "now": return t("promptCache.cheaperNow");
    case "never": return t("promptCache.notCheaper");
    case "tooLong": return t("promptCache.tooLong");
    case "from": return t("promptCache.cheaperFrom", { step: verdict.step });
    case "until": return t("promptCache.cheaperUntil", { step: verdict.step });
    default: return null;
  }
}

/** The picker's second line for a model of the comparison: `First $0.55 · Cheaper from step 18`; a model that cannot hold the chat says only that. */
export function costLine(t: Translate, cost: ModelCost | undefined, baseIsSelected: boolean): string | null {
  if (!cost) return null;
  const verdict = verdictText(t, cost.verdict, baseIsSelected);
  if (cost.first === null) return verdict;
  return verdict ? t("promptCache.pickerLine", { first: money(cost.first), verdict }) : t("promptCache.first", { first: money(cost.first) });
}
