import assert from "node:assert/strict";
import test from "node:test";

const { chatCacheStats, compareModelCosts, comparisonRows, promptCacheInfo, UNDECLARED_LIFETIME_MS } = await import("./prompt-cache.ts");

const MINUTE = 60_000;
const T0 = 1_800_000_000_000;
const sonnet = { provider: "anthropic", modelId: "sonnet" };
const opus = { provider: "anthropic", modelId: "opus" };
const haiku = { provider: "anthropic", modelId: "haiku" };
const glm = { provider: "zai", modelId: "glm" };

const at = (minutes) => T0 + minutes * MINUTE;
const key = (model) => `${model.provider}:${model.modelId}`;

/** An answer `minutes` after T0. `ttl` is the lifetime of the `writes` tokens it cached, null for a pure read. */
function answer(minutes, { provider = "anthropic", model = "sonnet", input = 2, reads = 100_000, writes = 1_000, output = 500, ttl = "1h" } = {}) {
  const usage = { input, output, cacheRead: reads, cacheWrite: writes };
  return {
    role: "assistant", provider, model, content: [], timestamp: at(minutes),
    usage: {
      ...usage,
      ...(writes > 0 && ttl ? { cttl: ttl === "1h" ? { ephemeral1h: writes } : { ephemeral5m: writes } } : {}),
    },
  };
}

/** An answer of `prompt` tokens that answered `output`, without touching the cache. */
const sized = (minutes, prompt, output) => ({
  role: "assistant", provider: "anthropic", model: "sonnet", content: [], timestamp: at(minutes),
  usage: { input: prompt, output, cacheRead: 0, cacheWrite: 0 },
});

/** An answer that never reached the model: no prompt tokens. */
const failed = (minutes) => ({
  role: "assistant", provider: "anthropic", model: "sonnet", content: [], timestamp: at(minutes), errorMessage: "rate limited",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

/** A GLM answer: the provider reports no cache lifetime. */
const glmAnswer = (minutes) => answer(minutes, { provider: "zai", model: "glm", ttl: null });

const compaction = (minutes) => ({ role: "custom", customType: "compaction", content: "summary", display: true, timestamp: at(minutes) });
const prompt = (minutes) => ({ role: "user", content: "go", timestamp: at(minutes) });

function close(actual, expected) {
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-9, `${actual} ≈ ${expected}`);
}

function assertEntry(info, expiresAt) {
  assert.equal(info.kind, "entry");
  assert.equal(info.expiresAt, expiresAt);
}

/** Figures within a rounding hair, the rest exactly. */
function assertCost(actual, expected) {
  assert.equal(actual.cached, expected.cached);
  assert.deepEqual(actual.verdict, expected.verdict);
  for (const field of ["first", "step", "fresh"]) {
    if (expected[field] === null) assert.equal(actual[field], null);
    else close(actual[field], expected[field]);
  }
}

// ---- entries -----------------------------------------------------------------

test("an answer that wrote a 1h entry keeps the chat cached for 60 minutes from its request", () => {
  assertEntry(promptCacheInfo([prompt(0), answer(10)], sonnet, null), at(70));
});

test("an answer that wrote a 5m entry keeps the chat cached for 5 minutes", () => {
  assertEntry(promptCacheInfo([answer(10, { ttl: "5m" })], sonnet, null), at(15));
});

test("an answer that only read the cache renews the lifetime of the last write", () => {
  assertEntry(promptCacheInfo([answer(0), answer(10, { writes: 0, ttl: null })], sonnet, null), at(70));
  assertEntry(promptCacheInfo([answer(0, { ttl: "5m" }), answer(10, { writes: 0, ttl: null })], sonnet, null), at(15));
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
  assert.deepEqual(promptCacheInfo(messages, haiku, null), { kind: "otherModel", tokens: 101_502 });
  assert.deepEqual(promptCacheInfo(messages, haiku, 120_000), { kind: "otherModel", tokens: 120_000 });
});

test("a model that never answered holds nothing once another provider gave the newest answer", () => {
  // The selected model did answer, but records no lifetime: still nothing to tell.
  assert.equal(promptCacheInfo([answer(0), glmAnswer(10)], glm, null), null);
  // Another provider gave the newest answer: whatever the selected one's provider says, it holds nothing.
  assert.deepEqual(promptCacheInfo([answer(0), glmAnswer(10)], { provider: "openai", modelId: "gpt" }, null), { kind: "otherModel", tokens: 101_502 });
  assert.deepEqual(promptCacheInfo([answer(0), glmAnswer(10)], { provider: "openai", modelId: "gpt" }, 90_000), { kind: "otherModel", tokens: 90_000 });
  // The newest answer from the selected model's own provider, without a lifetime, proves nothing.
  assert.equal(promptCacheInfo([glmAnswer(0), glmAnswer(10)], { provider: "zai", modelId: "glm-flash" }, null), null);
  // The selected model's own entry stands whatever another provider's newer answer says.
  assertEntry(promptCacheInfo([answer(0), glmAnswer(10)], sonnet, null), at(60));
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
  assertEntry(promptCacheInfo([answer(0), uncached], sonnet, null), at(60));
  assert.equal(promptCacheInfo([uncached], sonnet, null), null);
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

// ---- stats -------------------------------------------------------------------

test("the stats name the base, size the chat from the live count or the newest answer, and keep each model's entry", () => {
  const stats = chatCacheStats([answer(0), glmAnswer(5), answer(10, { model: "opus" })], 120_000);
  assert.equal(key(stats.base), "anthropic:opus");
  assert.equal(stats.size, 120_000);
  assert.deepEqual(stats.models.get("anthropic:opus"), { time: at(10), cached: 101_002, lifetime: 60 * MINUTE });
  assert.deepEqual(stats.models.get("anthropic:sonnet"), { time: at(0), cached: 101_002, lifetime: 60 * MINUTE });
  assert.deepEqual(stats.models.get("zai:glm"), { time: at(5), cached: 101_002, lifetime: null });
  assert.deepEqual([...stats.providerLifetimes], [["anthropic", 60 * MINUTE]]);
  assert.equal(chatCacheStats([answer(10)], null).size, 101_502);
  assert.equal(chatCacheStats([prompt(0), compaction(5)], null), null, "no answer since the compaction");
  assert.equal(chatCacheStats([], null), null);
});

test("an answer that only read the cache renews the entry's time; the newest lifetime is the one recorded", () => {
  const stats = chatCacheStats([answer(0, { ttl: "5m" }), answer(10, { writes: 0, ttl: null })], null);
  assert.deepEqual(stats.models.get("anthropic:sonnet"), { time: at(10), cached: 100_002, lifetime: 5 * MINUTE });
  assert.deepEqual([...stats.providerLifetimes], [["anthropic", 5 * MINUTE]]);
});

test("growth and answer are averaged over the newest pairs of neighbouring answers, negative growth skipped", () => {
  const messages = [sized(0, 10_000, 500), sized(1, 11_000, 600), sized(2, 12_500, 700), sized(3, 12_000, 800), sized(4, 13_000, 900), sized(5, 14_000, 1_000), sized(6, 15_000, 1_100)];
  const stats = chatCacheStats(messages, null);
  assert.equal(stats.growth, 1100);
  assert.equal(stats.answer, 860);
});

test("answers of another model in between neither join a pair nor hide the chat's own growth", () => {
  const messages = Array.from({ length: 12 }, (_, index) => ({ ...sized(index, 10_000 + index * 1_000, 800), ...(index > 0 && index < 9 ? { model: "sibling" } : {}) }));
  const stats = chatCacheStats(messages, null);
  assert.equal(stats.growth, 1000);
  assert.equal(stats.answer, 800);
});

test("with fewer than five growing pairs the defaults stand in", () => {
  const four = chatCacheStats([sized(0, 10_000, 500), sized(1, 11_000, 600), sized(2, 12_500, 700), sized(3, 12_000, 800)], null);
  assert.equal(four.growth, 1500);
  assert.equal(four.answer, 1000);
  // Five answers with one shrinking pair are four.
  const shrinking = chatCacheStats([sized(0, 10_000, 500), sized(1, 11_000, 600), sized(2, 12_000, 700), sized(3, 11_500, 800), sized(4, 12_500, 900)], null);
  assert.equal(shrinking.growth, 1500);
});

test("only the newest fifty pairs are averaged", () => {
  // Sixty answers: the newest fifty pairs grow 1 000 each, the nine older ones 5 000 each. Listed oldest first.
  const messages = Array.from({ length: 60 }, (_, position) => {
    const index = 59 - position;
    return sized(position + 1, index <= 50 ? 160_000 - index * 1_000 : 110_000 - (index - 50) * 5_000, 1_000);
  });
  const stats = chatCacheStats(messages, null);
  assert.equal(stats.growth, 1000);
  assert.equal(stats.answer, 1000);
});

// ---- prices ------------------------------------------------------------------

/** $ per million tokens. Opus writes at Anthropic's 1-hour rate, 2 x input. */
const OPUS_PRICE = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
const priced = (model, cost, extra = {}) => ({ ...model, cost, ...extra });
/** A zai model: write at `cacheWrite`, read at `cacheRead`. */
const zai = (modelId, cacheRead, cacheWrite, output, extra = {}) => priced({ provider: "zai", modelId }, { input: 1, output, cacheRead, cacheWrite }, extra);

/** Stats of a chat answered by the base at minute 0 with a 1-hour entry of 100 000 tokens; growth 1 000, answer 1 000. */
function statsOf({ size = 100_000, base = opus, baseTime = at(0), baseLifetime = 60 * MINUTE, models = {}, providerLifetimes = { anthropic: 60 * MINUTE } } = {}) {
  const entries = new Map([[key(base), { time: baseTime, cached: 100_000, lifetime: baseLifetime }]]);
  for (const [modelKey, entry] of Object.entries(models)) entries.set(modelKey, { time: null, cached: 0, lifetime: null, ...entry });
  return { size, base, growth: 1_000, answer: 1_000, models: entries, providerLifetimes: new Map(Object.entries(providerLifetimes)) };
}

/** A live 1-hour entry of the chat, answered at minute 0. */
const LIVE = { time: at(0), cached: 100_000, lifetime: 60 * MINUTE };
const NOW = at(30);

test("the base's figures: the cached request while its entry lives, the fresh one otherwise, and a constant step", () => {
  const costs = compareModelCosts(statsOf(), [priced(opus, OPUS_PRICE)], { now: NOW });
  assertCost(costs.get("anthropic:opus"), { first: 0.085, step: 0.085, fresh: 1.035, cached: true, verdict: { kind: "base" } });
  assertCost(compareModelCosts(statsOf(), [priced(opus, OPUS_PRICE)], { now: at(60) }).get("anthropic:opus"), { first: 1.035, step: 0.085, fresh: 1.035, cached: false, verdict: { kind: "base" } });
});

test("every cell of the verdict table, by hand: the base's first message and step are 0.085 each", () => {
  const models = [
    priced(opus, OPUS_PRICE),
    zai("now", 0.1, 0.5, 10),
    zai("flat", 0.745, 0.5, 10),
    zai("later", 0.8, 0.5, 10),
    zai("break-even", 0.375, 0.5, 44.5),
    zai("equal-first", 0.25, 0.5, 34.5),
    zai("dearer", 1, 1, 10),
    zai("barely", 0.494996, 0.5, 35),
    zai("hardly", 0.7451, 0.5, 10),
    zai("twin", 0.5, 10, 25),
  ];
  const costs = compareModelCosts(statsOf({ models: { "zai:twin": LIVE } }), models, { now: NOW });
  assertCost(costs.get("zai:now"), { first: 0.0605, step: 0.0205, fresh: 0.0605, cached: false, verdict: { kind: "now" } });
  assert.deepEqual(costs.get("zai:flat").verdict, { kind: "now" }, "df < 0, ds = 0");
  assertCost(costs.get("zai:later"), { first: 0.0605, step: 0.0905, fresh: 0.0605, cached: false, verdict: { kind: "until", step: 5 } });
  assertCost(costs.get("zai:break-even"), { first: 0.095, step: 0.0825, fresh: 0.095, cached: false, verdict: { kind: "from", step: 6 } });
  assert.deepEqual(costs.get("zai:equal-first").verdict, { kind: "from", step: 2 }, "df = 0, ds < 0");
  assertCost(costs.get("zai:dearer"), { first: 0.111, step: 0.111, fresh: 0.111, cached: false, verdict: { kind: "never" } });
  assert.deepEqual(costs.get("zai:barely").verdict, { kind: "never" }, "cheaper only from step 1 252");
  assert.deepEqual(costs.get("zai:hardly").verdict, { kind: "now" }, "cheaper for the first 2 450 steps");
  // A tie: the same figures as the base, cached like it.
  assertCost(costs.get("zai:twin"), { first: 0.085, step: 0.085, fresh: 1.035, cached: true, verdict: { kind: "never" } });
});

test("the long-context prices apply to the whole request above the threshold, not at it", () => {
  const model = zai("long", 0.1, 0.5, 10);
  model.cost.longContext = { inputThreshold: 100_000, input: 2, output: 20, cacheRead: 0.2, cacheWrite: 1 };
  assert.equal(compareModelCosts(statsOf({ size: 99_000 }), [model], { now: NOW }).get("zai:long").first, 0.06);
  assert.equal(compareModelCosts(statsOf({ size: 99_001 }), [model], { now: NOW }).get("zai:long").first, 0.120001);
});

test("Anthropic writes at its 1-hour rate unless its newest recorded lifetime in the chat is 5 minutes", () => {
  const sonnetPrice = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  const fresh = (providerLifetimes) => compareModelCosts(statsOf({ providerLifetimes }), [priced(sonnet, sonnetPrice)], { now: NOW }).get("anthropic:sonnet").fresh;
  assert.equal(fresh({ anthropic: 60 * MINUTE }), 0.621);
  assert.equal(fresh({}), 0.621, "no lifetime recorded: the 1-hour rate");
  assert.equal(fresh({ anthropic: 5 * MINUTE }), 0.39375);
});

test("a read or write price of 0 means none: the input price stands in", () => {
  const model = zai("plain", 0, 0, 10);
  model.cost.input = 2;
  const costs = compareModelCosts(statsOf({ models: { "zai:plain": LIVE } }), [priced(opus, OPUS_PRICE), model], { now: NOW });
  assertCost(costs.get("zai:plain"), { first: 0.212, step: 0.212, fresh: 0.212, cached: true, verdict: { kind: "never" } });
});

test("a provider that records no lifetime is counted as 30 minutes, for the comparison only", () => {
  assert.equal(UNDECLARED_LIFETIME_MS, 30 * MINUTE);
  const stats = statsOf({ base: glm, baseLifetime: null, providerLifetimes: {} });
  const model = zai("glm", 0.1, 1, 10);
  assertCost(compareModelCosts(stats, [model], { now: at(29) }).get("zai:glm"), { first: 0.021, step: 0.021, fresh: 0.111, cached: true, verdict: { kind: "base" } });
  assertCost(compareModelCosts(stats, [model], { now: at(31) }).get("zai:glm"), { first: 0.111, step: 0.021, fresh: 0.111, cached: false, verdict: { kind: "base" } });
});

test("while a run is active the base counts as cached past its time; other models' dead entries stay dead", () => {
  const stats = statsOf({ models: { "zai:twin": { ...LIVE, lifetime: 5 * MINUTE } } });
  const models = [priced(opus, OPUS_PRICE), zai("twin", 0.5, 10, 25)];
  const running = compareModelCosts(stats, models, { now: at(61), running: true });
  assertCost(running.get("anthropic:opus"), { first: 0.085, step: 0.085, fresh: 1.035, cached: true, verdict: { kind: "base" } });
  assert.equal(running.get("zai:twin").cached, false);
  assert.equal(compareModelCosts(stats, models, { now: at(61) }).get("anthropic:opus").first, 1.035);
});

test("the live context count sizes the figures, but never below the cached part of the entry looked at", () => {
  close(compareModelCosts(statsOf({ size: 150_000 }), [priced(opus, OPUS_PRICE)], { now: NOW }).get("anthropic:opus").first, 0.585);
  close(compareModelCosts(statsOf({ size: 50 }), [priced(opus, OPUS_PRICE)], { now: NOW }).get("anthropic:opus").first, 0.085);
});

test("a model whose window is below the next request holds no numbers; at the window it does", () => {
  const costs = compareModelCosts(statsOf(), [zai("small", 0.1, 0.5, 10, { contextWindow: 100_999 }), zai("fits", 0.1, 0.5, 10, { contextWindow: 101_000 })], { now: NOW });
  assertCost(costs.get("zai:small"), { first: null, step: null, fresh: null, cached: false, verdict: { kind: "tooLong" } });
  assert.equal(costs.get("zai:fits").first, 0.0605);
});

test("without a price for the base the rows show numbers without a verdict, and the base is still reported", () => {
  const costs = compareModelCosts(statsOf(), [zai("now", 0.1, 0.5, 10)], { now: NOW });
  assertCost(costs.get("anthropic:opus"), { first: null, step: null, fresh: null, cached: true, verdict: { kind: "base" } });
  assertCost(costs.get("zai:now"), { first: 0.0605, step: 0.0205, fresh: 0.0605, cached: false, verdict: null });
  // A model without a price is not reported at all.
  assert.equal(compareModelCosts(statsOf(), [{ provider: "zai", modelId: "free" }], { now: NOW }).has("zai:free"), false);
});

// ---- rows --------------------------------------------------------------------

/** Newer first, as the composer lists them. */
const OPTIONS = [
  { provider: "anthropic", modelId: "opus-5-6", name: "Opus 5.6", revision: "5.6", identity: { class: "claude", family: "opus" }, cost: OPUS_PRICE },
  { provider: "anthropic", modelId: "sonnet-5-6", name: "Sonnet 5.6", revision: "5.6", identity: { class: "claude", family: "sonnet" }, cost: OPUS_PRICE },
  { provider: "anthropic", modelId: "haiku-5-5", name: "Haiku 5.5", revision: "5.5", identity: { class: "claude", family: "haiku" }, cost: OPUS_PRICE },
  { provider: "zai", modelId: "glm-5.4", name: "GLM 5.4", revision: "5.4", identity: { class: "glm", family: "glm" }, cost: OPUS_PRICE },
  { provider: "zai", modelId: "glm-5.3", name: "GLM 5.3", revision: "5.3", identity: { class: "glm", family: "glm" }, cost: OPUS_PRICE },
  { provider: "openai", modelId: "gpt-5.2", name: "GPT-5.2", revision: "5.2", identity: { class: "gpt", family: "gpt" }, cost: OPUS_PRICE },
  { provider: "anthropic", modelId: "free", name: "Free" },
];
const OPUS_5_6 = { provider: "anthropic", modelId: "opus-5-6" };
const selected = { provider: "anthropic", modelId: "sonnet-5-6" };
/** Opus gave the newest answer; Sonnet and GPT-5.2 answered too. */
const ANSWERED = statsOf({ base: OPUS_5_6, models: { "anthropic:sonnet-5-6": LIVE, "openai:gpt-5.2": LIVE } });
const names = (rows) => rows.map((row) => row.name);

test("rows: selected, base, the other models that answered, then the recent ones; only priced ones but for the selected and the base", () => {
  const recent = ["zai:glm-5.3", "openai:gpt-5.2", "anthropic:haiku-5-5", "anthropic:free", "openai:gone"];
  assert.deepEqual(names(comparisonRows(OPTIONS, recent, ANSWERED, selected)), ["Sonnet 5.6", "Opus 5.6", "GPT-5.2", "Haiku 5.5"]);
});

test("a recent model that a newer revision of its family in the list replaces is skipped", () => {
  assert.deepEqual(names(comparisonRows(OPTIONS, ["zai:glm-5.3", "zai:glm-5.4"], ANSWERED, selected)), ["Sonnet 5.6", "Opus 5.6", "GPT-5.2", "GLM 5.4"]);
  // Another family or provider is no replacement.
  assert.deepEqual(names(comparisonRows(OPTIONS.filter((option) => option.modelId !== "glm-5.4"), ["zai:glm-5.3"], ANSWERED, selected)), ["Sonnet 5.6", "Opus 5.6", "GPT-5.2", "GLM 5.3"]);
});

test("the selected and the base model are rows without a price", () => {
  const free = { provider: "anthropic", modelId: "free" };
  assert.deepEqual(names(comparisonRows(OPTIONS, ["openai:gpt-5.2"], statsOf({ base: free }), free)), ["Free", "GPT-5.2"]);
  assert.deepEqual(names(comparisonRows(OPTIONS, ["openai:gpt-5.2"], statsOf({ base: free }), selected)), ["Sonnet 5.6", "Free", "GPT-5.2"]);
});

test("at most six rows", () => {
  assert.equal(comparisonRows(OPTIONS, ["zai:glm-5.4", "openai:gpt-5.2", "anthropic:haiku-5-5", "anthropic:opus-5-6", "anthropic:sonnet-5-6"], ANSWERED, selected).length, 5);
  const many = Array.from({ length: 9 }, (_, index) => ({ provider: "zai", modelId: `m-${index}`, name: `M${index}`, cost: OPUS_PRICE }));
  const base = statsOf({ base: { provider: "zai", modelId: "m-0" } });
  assert.deepEqual(comparisonRows(many, many.map((option) => `zai:${option.modelId}`), base, { provider: "zai", modelId: "m-1" }).map((row) => row.modelId), ["m-1", "m-0", "m-2", "m-3", "m-4", "m-5"]);
});

test("with no recent model left, the newest of each family of the selected model's provider", () => {
  assert.deepEqual(names(comparisonRows(OPTIONS, [], ANSWERED, selected)), ["Sonnet 5.6", "Opus 5.6", "GPT-5.2", "Haiku 5.5"]);
  // A newer revision of the selected family is the newest of it; an unpriced one is passed over.
  const newer = [{ provider: "anthropic", modelId: "sonnet-5-7", name: "Sonnet 5.7", revision: "5.7", identity: { class: "claude", family: "sonnet" }, cost: OPUS_PRICE }, ...OPTIONS];
  assert.deepEqual(names(comparisonRows(newer, [], ANSWERED, selected)), ["Sonnet 5.6", "Opus 5.6", "GPT-5.2", "Sonnet 5.7", "Haiku 5.5"]);
  // Recent models that are all skipped, unpriced or unknown leave the fallback too.
  assert.deepEqual(names(comparisonRows(OPTIONS, ["anthropic:free", "openai:gone"], ANSWERED, selected)), ["Sonnet 5.6", "Opus 5.6", "GPT-5.2", "Haiku 5.5"]);
  // No selected model: the base's provider.
  assert.deepEqual(names(comparisonRows(OPTIONS, [], ANSWERED, null)), ["Opus 5.6", "Sonnet 5.6", "GPT-5.2", "Haiku 5.5"]);
});
