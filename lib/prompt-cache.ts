import type { ModelPrices } from "./models-cache";
import { compareVersions, parseVersion } from "./model-order";
import type { AgentMessage, AssistantMessage, CustomMessage } from "./types";

/** The model the composer has selected. */
export interface PromptCacheModel {
  provider: string;
  modelId: string;
}

/** What the next message can expect from the provider's prompt cache. */
export type PromptCacheInfo =
  | {
    kind: "entry";
    /** Epoch ms. Every request of that model renews it; a compaction ends it. */
    expiresAt: number;
  }
  | {
    /** The selected model has no entry of its own: a sibling of the same provider does, or the chat was answered by another provider. */
    kind: "otherModel";
    /** Tokens the next message sends. */
    tokens: number;
  };

/** What is kept of a model that answered since the compaction. */
export interface CacheModelEntry {
  /** Request time of its newest answer that used the cache; null when none did, so the model holds nothing. */
  time: number | null;
  /** Tokens that answer sent: what its provider holds of the chat. */
  cached: number;
  /** The newest lifetime its answers recorded, ms; null when it records none. */
  lifetime: number | null;
}

export interface ChatCacheStats {
  /** Chat size C: the live context count, else the newest answer's prompt and output. */
  size: number;
  /** The model that gave the newest answer since the last compaction; switching is measured against it. */
  base: PromptCacheModel;
  /** Average prompt growth per step `g` and average answer `o`, tokens, over the newest pairs of neighbouring answers of one model. */
  growth: number;
  answer: number;
  /** Per model (`provider:modelId`) that answered since the compaction, newest answer first. */
  models: Map<string, CacheModelEntry>;
  /** Per provider that recorded one: the newest lifetime one of its answers recorded, ms. */
  providerLifetimes: Map<string, number>;
}

/** What the comparison reads of a pickable model; the composer's `ModelOption` carries it. */
export interface CostModel {
  provider: string;
  modelId: string;
  cost?: ModelPrices;
  contextWindow?: number;
}

/** How a model stands against the base by its prices: `from` cheaper from step `step` on, `until` cheaper for the first `step` steps. */
export type ComparisonVerdict = { kind: "from" | "until"; step: number };

/**
 * How a model stands against the base. `base`: the model itself. `now`: cheaper right away. `never`: not cheaper.
 * `tooLong`: it cannot hold the next request. Null without a price for the base.
 */
export type ModelVerdict = { kind: "base" | "now" | "never" | "tooLong" } | ComparisonVerdict | null;

export interface ModelCost {
  /** Dollars; null when the model cannot hold the chat. */
  first: number | null;
  /** Each step after the first. */
  step: number | null;
  /** The first message were the model's entry dead. */
  fresh: number | null;
  /** The model's entry lives at the time of the comparison. */
  cached: boolean;
  verdict: ModelVerdict;
}

type Usage = NonNullable<AssistantMessage["usage"]>;

interface Answer {
  /** Request start. */
  time: number;
  provider: string;
  model: string;
  usage: Usage;
  /** Tokens the request sent, cached or not. */
  prompt: number;
  output: number;
  /** It read or wrote the cache; one that did neither renews nothing. */
  usedCache: boolean;
}

const MINUTE = 60_000;

/** How far back the transcript is read. A model that last answered before that counts as not having read the chat, which its cache has not either. */
const MAX_SCAN = 1000;

/** How long an entry of a provider that records no lifetime is counted, for the comparison only: the chip says nothing about it. */
export const UNDECLARED_LIFETIME_MS = 30 * MINUTE;

/** Growth and answer are averaged over at most this many pairs of answers; over fewer than MIN_PAIRS the defaults stand in. */
const MAX_PAIRS = 50;
const MIN_PAIRS = 5;
const DEFAULT_GROWTH = 1500;
const DEFAULT_ANSWER = 1000;

/** A verdict step above this is none: "not cheaper" from there, "right away" for the first ones. */
const MAX_VERDICT_STEP = 999;

/** Dollar differences below this are no difference. */
const CENT_FRACTION = 1e-9;

/** At most this many models in the comparison. */
const MAX_COMPARISON_ROWS = 6;

export const modelKey = (provider: string, modelId: string): string => `${provider}:${modelId}`;

function isCompaction(message: AgentMessage): message is CustomMessage {
  return message.role === "custom" && message.customType === "compaction";
}

/** An answer that reached the model, with its request time: errors and aborted requests report no prompt tokens, and an expiry needs the time. */
function answerOf(message: AgentMessage): Answer | null {
  if (message.role !== "assistant" || message.timestamp === undefined || !message.usage) return null;
  const { input, cacheRead, cacheWrite, output } = message.usage;
  const prompt = input + cacheRead + cacheWrite;
  if (prompt === 0) return null;
  return { time: message.timestamp, provider: message.provider, model: message.model, usage: message.usage, prompt, output, usedCache: cacheRead + cacheWrite > 0 };
}

/** How long the entry written with `cttl` lives, null when it wrote nothing. Any 1h token makes it a 1h entry, as omp's own cache warmer reads it. */
function lifetimeOf(cttl: Usage["cttl"]): number | null {
  if (!cttl) return null;
  if ((cttl.ephemeral1h ?? 0) > 0) return 60 * MINUTE;
  return (cttl.ephemeral5m ?? 0) > 0 ? 5 * MINUTE : null;
}

/**
 * The answers newer than the newest compaction, newest first, within the last MAX_SCAN messages. A compaction voids
 * the cache. The messages it keeps are listed after it though older than it, so its time decides over the order.
 */
function recentAnswers(messages: readonly AgentMessage[]): Answer[] {
  const start = Math.max(0, messages.length - MAX_SCAN);
  let compactionIndex = start - 1;
  let compactionTime: number | undefined;
  for (let i = messages.length - 1; i >= start; i--) {
    if (isCompaction(messages[i])) {
      compactionIndex = i;
      compactionTime = messages[i].timestamp;
      break;
    }
  }
  const answers: Answer[] = [];
  for (let i = messages.length - 1; i > compactionIndex; i--) {
    const answer = answerOf(messages[i]);
    // Without a compaction timestamp the list order decides.
    if (answer && (compactionTime === undefined || answer.time > compactionTime)) answers.push(answer);
  }
  return answers;
}

/**
 * Whether the next message of `model` reads the provider's prompt cache, from the transcript's assistant answers.
 * The cache is per model and per provider; only answers newer than the newest compaction hold one.
 */
export function promptCacheInfo(
  messages: readonly AgentMessage[],
  model: PromptCacheModel | null,
  /** The context's live token count; null falls back to the newest answer's size. */
  contextTokens: number | null,
): PromptCacheInfo | null {
  if (!model) return null;
  const answers = recentAnswers(messages);
  const newest = answers[0];
  if (!newest) return null;
  const { provider, modelId } = model;
  let entry: Answer | null = null;
  let lifetime: number | undefined;
  // The newest answer of a sibling model that records a lifetime: the provider caches this chat, only not for the selected model.
  let sibling: Answer | null = null;
  let answered = false;
  for (const answer of answers) {
    if (answer.provider !== provider) continue;
    if (answer.model !== modelId) {
      if (!sibling && lifetimeOf(answer.usage.cttl) !== null) sibling = answer;
      continue;
    }
    answered = true;
    if (answer.usedCache) entry ??= answer;
    if (lifetime === undefined) lifetime = lifetimeOf(answer.usage.cttl) ?? undefined;
  }
  if (entry) {
    // Without a recorded lifetime there is nothing to tell; none is invented.
    return lifetime === undefined ? null : { kind: "entry", expiresAt: entry.time + lifetime };
  }
  // A selected model that never answered holds nothing whatever its provider says about lifetimes, once another
  // provider gave the newest answer.
  if (sibling || (!answered && newest.provider !== provider)) {
    return { kind: "otherModel", tokens: contextTokens ?? newest.prompt + newest.output };
  }
  return null;
}

/** What the transcript says about the provider caches holding this chat; null without an answer since the compaction. */
export function chatCacheStats(messages: readonly AgentMessage[], contextTokens: number | null): ChatCacheStats | null {
  const answers = recentAnswers(messages);
  const newest = answers[0];
  if (!newest) return null;
  const base = { provider: newest.provider, modelId: newest.model };
  const models = new Map<string, CacheModelEntry>();
  const providerLifetimes = new Map<string, number>();
  // The growth and answer of the newest MAX_PAIRS pairs of neighbouring answers of one model, negative growth skipped.
  let previous: Answer | null = null;
  let pairs = 0;
  let counted = 0;
  let growthSum = 0;
  let answerSum = 0;
  for (const answer of answers) {
    const key = modelKey(answer.provider, answer.model);
    const entry = models.get(key) ?? { time: null, cached: 0, lifetime: null };
    const lifetime = lifetimeOf(answer.usage.cttl);
    // Newest first: what is set first is the newest.
    if (answer.usedCache && entry.time === null) {
      entry.time = answer.time;
      entry.cached = answer.prompt;
    }
    if (entry.lifetime === null && lifetime !== null) entry.lifetime = lifetime;
    models.set(key, entry);
    if (lifetime !== null && !providerLifetimes.has(answer.provider)) providerLifetimes.set(answer.provider, lifetime);
    if (previous?.provider === answer.provider && previous.model === answer.model && pairs < MAX_PAIRS) {
      pairs += 1;
      const growth = previous.prompt - answer.prompt;
      if (growth >= 0) {
        counted += 1;
        growthSum += growth;
        answerSum += previous.output;
      }
    }
    previous = answer;
  }
  const averaged = counted >= MIN_PAIRS;
  return {
    size: contextTokens ?? newest.prompt + newest.output,
    base,
    growth: averaged ? growthSum / counted : DEFAULT_GROWTH,
    answer: averaged ? answerSum / counted : DEFAULT_ANSWER,
    models,
    providerLifetimes,
  };
}

/** The model's entry while it lives at `now`; a run keeps the base's alive, as omp may renew it in ways the transcript does not show. */
function liveEntry(entry: CacheModelEntry | undefined, now: number, running: boolean, isBase: boolean): CacheModelEntry | null {
  if (!entry || entry.time === null) return null;
  return (running && isBase) || now < entry.time + (entry.lifetime ?? UNDECLARED_LIFETIME_MS) ? entry : null;
}

function requestCost(model: CostModel, prices: ModelPrices, entry: CacheModelEntry | undefined, stats: ChatCacheStats, now: number, running: boolean, isBase: boolean): Omit<ModelCost, "verdict"> {
  const live = liveEntry(entry, now, running, isBase);
  const cached = live !== null;
  // Never below the cached part of the entry looked at.
  const size = Math.max(stats.size, entry?.cached ?? 0);
  const next = size + stats.growth;
  const { contextWindow } = model;
  if (contextWindow !== undefined && contextWindow < next) return { first: null, step: null, fresh: null, cached };
  // The long-context prices apply to the whole request above the threshold.
  const tier = prices.longContext && next > prices.longContext.inputThreshold ? prices.longContext : prices;
  // A price of 0 means none is known: the plain input price stands in.
  const read = tier.cacheRead || tier.input;
  const write = model.provider === "anthropic"
    ? (stats.providerLifetimes.get(model.provider) === 5 * MINUTE ? tier.cacheWrite : 2 * tier.input)
    : (tier.cacheWrite || tier.input);
  const output = stats.answer * tier.output;
  const perMillion = 1e-6;
  const fresh = (next * write + output) * perMillion;
  const first = live ? (live.cached * read + (next - live.cached) * write + output) * perMillion : fresh;
  const step = (size * read + stats.growth * write + output) * perMillion;
  return { first, step, fresh, cached };
}

/** The table of verdicts: rows `df < 0` / `df >= 0` against the base's first message, columns `ds < 0` / `ds >= 0` against its step. */
function verdictOf(df: number, ds: number): ComparisonVerdict | { kind: "now" | "never" } {
  const first = Math.abs(df) < CENT_FRACTION ? 0 : df;
  const each = Math.abs(ds) < CENT_FRACTION ? 0 : ds;
  if (first < 0) {
    if (each <= 0) return { kind: "now" };
    const steps = Math.ceil(-first / each);
    return steps > MAX_VERDICT_STEP ? { kind: "now" } : { kind: "until", step: steps };
  }
  if (each >= 0) return { kind: "never" };
  const steps = Math.floor(first / -each) + 2;
  return steps > MAX_VERDICT_STEP ? { kind: "never" } : { kind: "from", step: steps };
}

/**
 * What the next message and each step after cost with each priced model of `models`, and how each stands against the
 * base. The base is always reported, priced or not.
 */
export function compareModelCosts(
  stats: ChatCacheStats,
  models: readonly CostModel[],
  { now, running = false }: { now: number; running?: boolean },
): Map<string, ModelCost> {
  const baseKey = modelKey(stats.base.provider, stats.base.modelId);
  const requests = new Map<string, Omit<ModelCost, "verdict">>();
  let base: Omit<ModelCost, "verdict"> | null = null;
  for (const model of models) {
    const { cost } = model;
    if (!cost) continue;
    const key = modelKey(model.provider, model.modelId);
    const request = requestCost(model, cost, stats.models.get(key), stats, now, running, key === baseKey);
    requests.set(key, request);
    if (key === baseKey) base = request;
  }
  if (!base) {
    base = { first: null, step: null, fresh: null, cached: liveEntry(stats.models.get(baseKey), now, running, true) !== null };
    requests.set(baseKey, base);
  }
  const costs = new Map<string, ModelCost>();
  for (const [key, request] of requests) {
    let verdict: ModelVerdict = null;
    if (key === baseKey) verdict = { kind: "base" };
    else if (request.first === null) verdict = { kind: "tooLong" };
    else if (base.first !== null && base.step !== null && request.step !== null) verdict = verdictOf(request.first - base.first, request.step - base.step);
    costs.set(key, { ...request, verdict });
  }
  return costs;
}

/** What `comparisonRows` reads of a pickable model; the composer's `ModelOption` carries it. */
export interface ComparableModel {
  provider: string;
  modelId: string;
  /** omp `identity.revision`. */
  revision?: string;
  identity?: { class: string; family?: string };
  cost?: ModelPrices;
}

const familyOf = (model: Pick<ComparableModel, "identity">): string => `${model.identity?.class ?? ""}\n${model.identity?.family ?? ""}`;

/** Whether `candidates` holds a newer revision of the model's own family (`identity` class and family) at its provider. */
function superseded(model: ComparableModel, candidates: readonly ComparableModel[]): boolean {
  const revision = parseVersion(model.revision);
  return candidates.some((other) => {
    if (other === model || other.provider !== model.provider || familyOf(other) !== familyOf(model)) return false;
    const newer = parseVersion(other.revision);
    return newer !== null && (revision === null || compareVersions(newer, revision) > 0);
  });
}

/**
 * The models the cache panel compares, in its order: the selected one, the base, the other models that answered in
 * this chat, then `recentModels`; only models with a price, except the selected and the base one. A recent model that
 * a newer revision of its own family in the list replaces is skipped. Without a recent model, or with a single row, the
 * newest of each family of the selected model's provider. At most 6.
 */
export function comparisonRows<T extends ComparableModel>(
  modelOptions: readonly T[],
  /** `provider:modelId`, most used first. */
  recentModels: readonly string[],
  stats: ChatCacheStats,
  selected: PromptCacheModel | null,
): T[] {
  const byKey = new Map(modelOptions.map((option) => [modelKey(option.provider, option.modelId), option]));
  const selectedKey = selected ? modelKey(selected.provider, selected.modelId) : null;
  const baseKey = modelKey(stats.base.provider, stats.base.modelId);
  // The models with a price, and the selected and the base one whatever their prices.
  const candidates = modelOptions.filter((option) => {
    const key = modelKey(option.provider, option.modelId);
    return option.cost !== undefined || key === selectedKey || key === baseKey;
  });
  const candidateKeys = new Set(candidates.map((option) => modelKey(option.provider, option.modelId)));
  const rows = new Map<string, T>();
  const add = (key: string | null) => {
    const option = key !== null && candidateKeys.has(key) ? byKey.get(key) : undefined;
    if (option) rows.set(modelKey(option.provider, option.modelId), option);
  };
  add(selectedKey);
  add(baseKey);
  // Newest answer first, as the stats list them.
  for (const key of stats.models.keys()) add(key);
  const recent = recentModels
    .map((key) => byKey.get(key))
    .filter((option): option is T => option !== undefined && candidateKeys.has(modelKey(option.provider, option.modelId)) && !superseded(option, candidates));
  for (const option of recent) add(modelKey(option.provider, option.modelId));
  if (recent.length === 0 || rows.size < 2) {
    const provider = (selected ?? stats.base).provider;
    const families = new Set<string>();
    for (const option of candidates) {
      // The options are newest first.
      if (option.provider !== provider || families.has(familyOf(option))) continue;
      families.add(familyOf(option));
      add(modelKey(option.provider, option.modelId));
    }
  }
  return [...rows.values()].slice(0, MAX_COMPARISON_ROWS);
}
