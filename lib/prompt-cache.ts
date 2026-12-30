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
    /** Cost of the next message's prompt in dollars, or null when a price is not known. */
    withCache: number | null;
    withoutCache: number | null;
  }
  | {
    /** The selected model has no entry of its own; a sibling of the same provider does. */
    kind: "otherModel";
    /** Tokens the next message sends. */
    tokens: number;
  };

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
 * Whether the next message of `model` reads the provider's prompt cache, from the transcript's
 * assistant answers. The cache is per model and per provider; only answers newer than the newest
 * compaction hold one.
 */
export function promptCacheInfo(
  messages: readonly AgentMessage[],
  model: PromptCacheModel | null,
  /** The context's live token count; null falls back to the newest answer's size. */
  contextTokens: number | null,
): PromptCacheInfo | null {
  if (!model) return null;
  const { provider, modelId } = model;
  const start = Math.max(0, messages.length - MAX_SCAN);

  // A compaction voids the cache. The messages it keeps are listed after it though older than
  // it, so it is found before any answer is trusted.
  let compactionIndex = -1;
  let compactionTime: number | undefined;
  for (let i = messages.length - 1; i >= start; i--) {
    if (isCompaction(messages[i])) {
      compactionIndex = i;
      compactionTime = messages[i].timestamp;
      break;
    }
  }
  let entry: Answer | null = null;
  let lifetime: number | undefined;
  let newest: Answer | null = null;
  let sibling: Answer | null = null;
  let readRate: number | null = null;
  let writeRate: number | null = null;

  for (let i = messages.length - 1; i >= start; i--) {
    // Before the newest compaction only prices are left to find; they do not depend on the cache.
    if (i < compactionIndex && (!entry || lifetime === undefined)) break;
    const answer = answerOf(messages[i]);
    if (!answer) continue;
    // Without a compaction timestamp the list order decides.
    if (i > compactionIndex && (compactionTime === undefined || answer.time > compactionTime)) {
      newest ??= answer;
      if (answer.provider === provider) {
        if (answer.model === modelId) {
          if (answer.usedCache) entry ??= answer;
          if (lifetime === undefined) lifetime = lifetimeOf(answer.usage.cttl) ?? undefined;
        } else {
          sibling ??= lifetimeOf(answer.usage.cttl) !== null ? answer : null;
        }
      }
    }
    if (answer.provider === provider && answer.model === modelId) {
      const { cacheRead, cacheWrite } = answer.usage;
      // An imported session may carry token counts without a cost.
      const cost: Partial<Usage["cost"]> = answer.usage.cost ?? {};
      if (readRate === null && cacheRead > 0 && cost.cacheRead) readRate = cost.cacheRead / cacheRead;
      if (writeRate === null && cacheWrite > 0 && cost.cacheWrite) writeRate = cost.cacheWrite / cacheWrite;
    }
    if (entry && lifetime !== undefined && readRate !== null && writeRate !== null && (newest || contextTokens !== null)) break;
  }

  if (!entry) {
    return sibling && newest ? { kind: "otherModel", tokens: contextTokens ?? newest.prompt + newest.output } : null;
  }
  // Without a recorded lifetime there is nothing to tell; none is invented.
  if (lifetime === undefined) return null;
  const cached = entry.prompt;
  const total = Math.max(contextTokens ?? newest!.prompt + newest!.output, cached);
  return {
    kind: "entry",
    expiresAt: entry.time + lifetime,
    withCache: readRate !== null && writeRate !== null ? cached * readRate + (total - cached) * writeRate : null,
    withoutCache: writeRate !== null ? total * writeRate : null,
  };
}
