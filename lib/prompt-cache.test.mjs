import assert from "node:assert/strict";
import test from "node:test";

const { promptCacheInfo } = await import("./prompt-cache.ts");

const MINUTE = 60_000;
const T0 = 1_800_000_000_000;
const sonnet = { provider: "anthropic", modelId: "sonnet" };
const opus = { provider: "anthropic", modelId: "opus" };
const glm = { provider: "zai", modelId: "glm" };

/** Prices per token: input $3/M, output $15/M, cache read $1/M, cache write $4/M. */
const PRICE = { input: 3e-6, output: 15e-6, cacheRead: 1e-6, cacheWrite: 4e-6 };

const at = (minutes) => T0 + minutes * MINUTE;

/** An answer `minutes` after T0. `ttl` is the lifetime of the `writes` tokens it cached, null for a pure read. */
function answer(minutes, { provider = "anthropic", model = "sonnet", input = 2, reads = 100_000, writes = 1_000, output = 500, ttl = "1h", price = {} } = {}) {
  const usage = { input, output, cacheRead: reads, cacheWrite: writes };
  return {
    role: "assistant", provider, model, content: [], timestamp: at(minutes),
    usage: {
      ...usage,
      ...(writes > 0 && ttl ? { cttl: ttl === "1h" ? { ephemeral1h: writes } : { ephemeral5m: writes } } : {}),
      cost: Object.fromEntries(Object.entries({ ...PRICE, ...price }).map(([key, rate]) => [key, usage[key] * rate])),
    },
  };
}

/** An answer that never reached the model: no prompt tokens. */
const failed = (minutes) => ({
  role: "assistant", provider: "anthropic", model: "sonnet", content: [], timestamp: at(minutes), errorMessage: "rate limited",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

/** A GLM answer: the provider reports no cache lifetime. */
const glmAnswer = (minutes) => answer(minutes, { provider: "zai", model: "glm", ttl: null });

const compaction = (minutes) => ({ role: "custom", customType: "compaction", content: "summary", display: true, timestamp: at(minutes) });
const prompt = (minutes) => ({ role: "user", content: "go", timestamp: at(minutes) });

/** The entry's cost picture: the default answer caches 101 002 tokens and writes 500 more, a pure read 100 002. */
function costs(contextTokens, cached = 101_002) {
  const total = contextTokens ?? cached + 500;
  return { withCache: cached * PRICE.cacheRead + (total - cached) * PRICE.cacheWrite, withoutCache: total * PRICE.cacheWrite };
}

function close(actual, expected) {
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-9, `${actual} ≈ ${expected}`);
}

function assertEntry(info, expiresAt, contextTokens = undefined, cached = undefined) {
  assert.equal(info.kind, "entry");
  assert.equal(info.expiresAt, expiresAt);
  close(info.withCache, costs(contextTokens, cached).withCache);
  close(info.withoutCache, costs(contextTokens, cached).withoutCache);
}

// ---- entries -----------------------------------------------------------------

test("an answer that wrote a 1h entry keeps the chat cached for 60 minutes from its request", () => {
  assertEntry(promptCacheInfo([prompt(0), answer(10)], sonnet, null), at(70));
});

test("an answer that wrote a 5m entry keeps the chat cached for 5 minutes", () => {
  assertEntry(promptCacheInfo([answer(10, { ttl: "5m" })], sonnet, null), at(15));
});

test("an answer that only read the cache renews the lifetime of the last write", () => {
  const READ_ONLY = 100_002;
  assertEntry(promptCacheInfo([answer(0), answer(10, { writes: 0, ttl: null })], sonnet, null), at(70), undefined, READ_ONLY);
  assertEntry(promptCacheInfo([answer(0, { ttl: "5m" }), answer(10, { writes: 0, ttl: null })], sonnet, null), at(15), undefined, READ_ONLY);
});

test("a mixed write counts as the longer lifetime, as omp's own cache warmer reads it", () => {
  const mixed = answer(10);
  mixed.usage.cttl = { ephemeral5m: 900, ephemeral1h: 100 };
  assertEntry(promptCacheInfo([mixed], sonnet, null), at(70));
});

test("a provider that records no lifetime gets no entry; none is invented", () => {
  assert.equal(promptCacheInfo([glmAnswer(0), glmAnswer(10)], glm, null), null);
});

// ---- models ------------------------------------------------------------------

test("the cache is per model: a sibling's answer is another model's entry, and switching back restores it", () => {
  const messages = [answer(0), answer(10, { model: "opus" })];
  assertEntry(promptCacheInfo(messages, sonnet, null), at(60));
  assertEntry(promptCacheInfo(messages, opus, null), at(70));
  assert.deepEqual(promptCacheInfo(messages, { provider: "anthropic", modelId: "haiku" }, null), { kind: "otherModel", tokens: 101_502 });
  assert.deepEqual(promptCacheInfo(messages, { provider: "anthropic", modelId: "haiku" }, 120_000), { kind: "otherModel", tokens: 120_000 });
});

test("another provider's answers are neither an entry nor a sibling", () => {
  const messages = [answer(0), glmAnswer(10)];
  assert.equal(promptCacheInfo(messages, glm, null), null);
  assert.equal(promptCacheInfo(messages, { provider: "openai", modelId: "gpt" }, null), null);
});

// ---- compaction --------------------------------------------------------------

test("a compaction newer than the last answer voids the entry", () => {
  assert.equal(promptCacheInfo([answer(0), compaction(10)], sonnet, null), null);
  // Mid-turn, the messages a compaction keeps are listed after it though older than it.
  assert.equal(promptCacheInfo([compaction(10), answer(0)], sonnet, null), null);
  assert.equal(promptCacheInfo([answer(-5), compaction(10), answer(0)], sonnet, null), null);
});

test("answers after a compaction are entries again; the ones it kept are not", () => {
  assertEntry(promptCacheInfo([answer(-5), compaction(5), answer(0), answer(10)], sonnet, null), at(70));
  // No timestamps on the compaction: the list order decides.
  const undated = { ...compaction(5), timestamp: undefined };
  assertEntry(promptCacheInfo([answer(-5), undated, answer(10)], sonnet, null), at(70));
  assert.equal(promptCacheInfo([answer(0), undated], sonnet, null), null);
});

// ---- answers without tokens --------------------------------------------------

test("answers that never reached the model are skipped", () => {
  assertEntry(promptCacheInfo([answer(0), failed(10)], sonnet, null), at(60));
});

test("an answer that neither read nor wrote the cache renews nothing", () => {
  const uncached = answer(10, { reads: 0, writes: 0, input: 102_000 });
  assertEntry(promptCacheInfo([answer(0), uncached], sonnet, null), at(60), 102_500);
  assert.equal(promptCacheInfo([uncached], sonnet, null), null);
});

// ---- costs -------------------------------------------------------------------

test("an answer without a recorded cost has no price and does not throw", () => {
  const imported = answer(0);
  delete imported.usage.cost;
  const info = promptCacheInfo([imported], sonnet, null);
  assert.deepEqual([info.expiresAt, info.withCache, info.withoutCache], [at(60), null, null]);
});

test("a price nobody recorded stays unknown instead of becoming free", () => {
  const noReadPrice = [answer(10, { price: { cacheRead: 0 } })];
  const info = promptCacheInfo(noReadPrice, sonnet, null);
  assert.equal(info.kind, "entry");
  assert.equal(info.withCache, null);
  close(info.withoutCache, costs().withoutCache);

  const noWritePrice = [answer(0, { price: { cacheWrite: 0 } }), answer(10, { price: { cacheWrite: 0 } })];
  const both = promptCacheInfo(noWritePrice, sonnet, null);
  assert.equal(both.withCache, null);
  assert.equal(both.withoutCache, null);
});

test("the live context count sizes the estimate, but never below the cached part", () => {
  assertEntry(promptCacheInfo([answer(10)], sonnet, 150_000), at(70), 150_000);
  assertEntry(promptCacheInfo([answer(10)], sonnet, 50), at(70), 101_002);
});

// ---- nothing to tell ---------------------------------------------------------

test("no messages or no selected model means no answer", () => {
  assert.equal(promptCacheInfo([], sonnet, null), null);
  assert.equal(promptCacheInfo([answer(10)], null, null), null);
});

test("answers further back than the walk reaches count as not read", () => {
  assert.equal(promptCacheInfo([answer(1), ...Array(1000).fill(prompt(0))], sonnet, null), null);
  assertEntry(promptCacheInfo([answer(1), ...Array(900).fill(prompt(0))], sonnet, null), at(61));
});
