import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { compareModelEntries, normalizeModelId, parseVersion, releaseDateKey, sortModelEntries } = await import("./model-order.ts");

const entry = (provider, id, name, extra = {}) => ({ provider, id, name: name ?? id, ...extra });

// The owner's models (models.dev dates of 2026-12-29) plus models that do not exist yet.
const OPUS_5_6 = entry("anthropic", "claude-opus-5-6", "Claude Opus 5.6", { releaseDate: "2026-12-21" });
const OPUS_5 = entry("anthropic", "claude-opus-5", "Claude Opus 5", { releaseDate: "2026-07-24" });
const OPUS_4_5 = entry("anthropic", "claude-opus-4-5", "Claude Opus 4.5", { releaseDate: "2025-11-24" });
const OPUS_5_7 = entry("anthropic", "claude-opus-5-7", "Claude Opus 5.7", { revision: "5.7.0" });
const OPUS_6 = entry("anthropic", "claude-opus-6", "Claude Opus 6", { revision: "6.0.0" });
const GLM_5_4 = entry("zai", "glm-5.4", "GLM-5.4", { releaseDate: "2026-11-23" });
const GLM_5_3_FLASHX = entry("zai", "glm-5.3-flashx", "GLM-5.3-FlashX", { releaseDate: "2026-09-18" });
const GLM_5_3_FLASH = entry("zai", "glm-5.3-flash", "GLM-5.3-Flash", { releaseDate: "2026-08-26" });
const GLM_5_3 = entry("zai", "glm-5.3", "GLM-5.3", { releaseDate: "2026-08-14" });
const GLM_4_32B = entry("zai", "glm-4-32b-0414-128k", "GLM-4-32B-0414-128K", { releaseDate: "2025-04-14" });
const GLM_6 = entry("zai", "glm-6", "GLM-6", { revision: "6.0.0" });

test("release dates compare newest first and a month-only date counts as a day", () => {
  assert.equal(releaseDateKey("2026-12-21"), "2026-12-21");
  assert.equal(releaseDateKey(" 2025-09 "), "2025-09-01");
  assert.equal(releaseDateKey("2025-13-01"), null);
  assert.equal(releaseDateKey("20250101"), null);
  assert.equal(releaseDateKey(undefined), null);
});

test("versions come from a dotted number, a dashed pair or a lone number; dates, [1m], @date and :thinking are not versions", () => {
  assert.deepEqual(parseVersion("5.3.0"), [5, 3, 0]);
  assert.deepEqual(parseVersion("GLM-5.3-Flash"), [5, 3]);
  assert.deepEqual(parseVersion("claude-opus-4-5"), [4, 5]);
  assert.deepEqual(parseVersion("claude-opus-4-5-20251101"), [4, 5]);
  assert.deepEqual(parseVersion("claude-opus-5-6[1m]"), [5, 6]);
  assert.deepEqual(parseVersion("claude-opus-5-6@20251101"), [5, 6]);
  assert.deepEqual(parseVersion("claude-opus-5-6:thinking"), [5, 6]);
  assert.deepEqual(parseVersion("gpt-5-2025-08-07"), [5]);
  assert.deepEqual(parseVersion("gpt-5-2000"), [5]);
  assert.deepEqual(parseVersion("GLM-4-32B-0414-128K"), [4]);
  assert.deepEqual(parseVersion("Claude Opus 5"), [5]);
  assert.deepEqual(parseVersion("o3-mini"), [3]);
  assert.deepEqual(parseVersion("Llama 3.1 8B"), [3, 1]);
  assert.deepEqual(parseVersion("custom-model"), null);
  assert.deepEqual(parseVersion(""), null);
});

test("ids lose their provider namespace and catalog suffixes before matching models.dev", () => {
  assert.equal(normalizeModelId("claude-opus-5-6"), "claude-opus-5-6");
  assert.equal(normalizeModelId("openrouter/anthropic/claude-opus-5-6"), "claude-opus-5-6");
  assert.equal(normalizeModelId("claude-opus-5-6[1m]"), "claude-opus-5-6");
  assert.equal(normalizeModelId("claude-opus-5-6:thinking"), "claude-opus-5-6");
  assert.equal(normalizeModelId("claude-opus-5-6@20251101"), "claude-opus-5-6");
  assert.equal(normalizeModelId("claude-opus-5-6[1m]:thinking@20251101"), "claude-opus-5-6");
});

test("newest released first; without a date, revision highest first, after the dated ones; ties by name", () => {
  const sorted = [OPUS_4_5, OPUS_5_7, GLM_5_3, OPUS_5_6, GLM_6, OPUS_5, GLM_4_32B, OPUS_6, GLM_5_4, GLM_5_3_FLASH, GLM_5_3_FLASHX]
    .sort(compareModelEntries)
    .map((item) => item.id);
  assert.deepEqual(sorted, [
    "claude-opus-5-6", "glm-5.4", "glm-5.3-flashx", "glm-5.3-flash", "glm-5.3", "claude-opus-5", "claude-opus-4-5", "glm-4-32b-0414-128k",
    "claude-opus-6", "glm-6", "claude-opus-5-7",
  ]);
});

test("the same date goes by revision first, then the name", () => {
  const sorted = [
    entry("p", "zeta-5-6", "Zeta", { releaseDate: "2026-12-21", revision: "5.6.0" }),
    entry("p", "alpha-6", "Alpha", { releaseDate: "2026-12-21", revision: "6.0.0" }),
    entry("p", "beta", "Beta", { releaseDate: "2026-12-21" }),
    entry("p", "alpha-5-7", "Alpha", { releaseDate: "2026-12-21", revision: "5.7.0" }),
  ].sort(compareModelEntries).map((item) => item.id);
  assert.deepEqual(sorted, ["alpha-6", "alpha-5-7", "zeta-5-6", "beta"]);
});

test("the order is a total order: every shuffle of a mixed list sorts the same", () => {
  const sample = [
    OPUS_5_6, OPUS_4_5, GLM_5_4, GLM_6, OPUS_6, OPUS_5_7,
    entry("anthropic", "claude-opus-5-6", "Claude Opus 5.6", { releaseDate: "2026-12-21", revision: "5.6.0" }),
    entry("amazon-bedrock", "global.anthropic.claude-opus-5-6", "Claude Opus 5.6", { releaseDate: "2026-12-21", revision: "5.6.0" }),
    entry("p", "same-date-a", "Gamma", { releaseDate: "2026-08", revision: "2.1.0" }),
    entry("p", "same-date-b", "Gamma", { releaseDate: "2026-08-01", revision: "2.0.0" }),
    entry("p", "undated-z", "Zed", { revision: "9.0.0" }),
    entry("p", "undated-a", "Ann"),
  ];
  const ids = (list) => list.map((item) => `${item.provider}:${item.id}`);
  const expected = ids(sortModelEntries(sample));
  let seed = 20261229;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let round = 0; round < 100; round += 1) {
    const shuffled = [...sample];
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
      const pick = Math.floor(random() * (index + 1));
      [shuffled[index], shuffled[pick]] = [shuffled[pick], shuffled[index]];
    }
    assert.deepEqual(ids([...shuffled].sort(compareModelEntries)), expected, `shuffle ${round}`);
    assert.deepEqual(ids(sortModelEntries(shuffled)), expected, `shuffle ${round} (sortModelEntries)`);
  }
});

test("once models.dev dates a new model it lands on top, for any future version", () => {
  const sorted = [OPUS_5_6, { ...OPUS_5_7, releaseDate: "2027-03-02" }, { ...OPUS_6, releaseDate: "2027-11-10" }, { ...GLM_6, releaseDate: "2027-01-15" }]
    .sort(compareModelEntries)
    .map((item) => item.id);
  assert.deepEqual(sorted, ["claude-opus-6", "claude-opus-5-7", "glm-6", "claude-opus-5-6"]);
});

test("a month-only date sorts among the days of its month and ties fall back to the name", () => {
  const sorted = [
    entry("p", "a", "A", { releaseDate: "2026-08" }),
    entry("p", "b", "B", { releaseDate: "2026-08-26" }),
    entry("p", "c", "C", { releaseDate: "2026-08" }),
  ].sort(compareModelEntries).map((item) => item.id);
  assert.deepEqual(sorted, ["b", "a", "c"]);
});

test("the same model behind two providers: the current provider wins the tie, else the provider name does", () => {
  const bedrock = entry("amazon-bedrock", "global.anthropic.claude-opus-5-6", "Claude Opus 5.6", { releaseDate: "2026-12-21" });
  assert.deepEqual([bedrock, OPUS_5_6].sort(compareModelEntries).map((item) => item.provider), ["amazon-bedrock", "anthropic"]);
  const options = { currentProvider: "anthropic" };
  assert.deepEqual([bedrock, OPUS_5_6].sort((a, b) => compareModelEntries(a, b, options)).map((item) => item.provider), ["anthropic", "amazon-bedrock"]);
});

const { filterModelOptions, intelligenceForLevel, modelIntelligence, searchModelOptions } = await import("../components/ChatInput-model-options.ts");

const option = (item, extra = {}) => ({ provider: item.provider, modelId: item.id, name: item.name, releaseDate: item.releaseDate, revision: item.revision, ...extra });

test("search: a match in the model's name or id ranks above one only in the provider's name, then newest first", () => {
  const options = [OPUS_4_5, OPUS_5_6, GLM_5_4, GLM_5_3_FLASH, GLM_5_3_FLASHX, GLM_6, entry("gpt-cache", "glm-4.6", "GLM-4.6", { releaseDate: "2027-01-01" })]
    .sort(compareModelEntries).map((item) => option(item));

  assert.deepEqual(searchModelOptions(options, "opus", "en").map((item) => item.modelId), ["claude-opus-5-6", "claude-opus-4-5"]);
  assert.deepEqual(searchModelOptions(options, "glm", "en").map((item) => item.modelId), ["glm-4.6", "glm-5.4", "glm-5.3-flashx", "glm-5.3-flash", "glm-6"]);
  // "gpt" only matches the provider "gpt-cache": below every model whose own id says gpt.
  const gpt = option(entry("openai", "gpt-5.6-sol", "GPT-5.6 Sol", { releaseDate: "2026-07-09" }));
  assert.deepEqual(searchModelOptions([gpt, ...options], "gpt", "en").map((item) => item.modelId), ["gpt-5.6-sol", "glm-4.6"]);
  // A blank query leaves the list alone.
  assert.equal(searchModelOptions(options, "  ", "en"), options);
  assert.deepEqual(filterModelOptions(options, "anthropic", "en").map((item) => item.modelId), ["claude-opus-5-6", "claude-opus-4-5"]);
});

test("search: the current provider wins between identical models", () => {
  const bedrock = option(entry("amazon-bedrock", "global.anthropic.claude-opus-5-6", "Claude Opus 5.6", { releaseDate: "2026-12-21" }));
  const options = [bedrock, option(OPUS_5_6)];
  assert.deepEqual(searchModelOptions(options, "opus", "en", "anthropic")[0].provider, "anthropic");
  assert.deepEqual(searchModelOptions(options, "opus", "en", "amazon-bedrock")[0].provider, "amazon-bedrock");
});

test("the composer's score: the level's own, else the model's best level, else omp's catalog score", () => {
  const measured = option(OPUS_5_6, { intelligence: 60, intelligenceByLevel: { low: 58, high: 68, xhigh: 71 } });
  assert.deepEqual(modelIntelligence(measured), { value: 71, source: "aa", exact: false });
  assert.deepEqual(intelligenceForLevel(measured, "high"), { value: 68, source: "aa", exact: true });
  assert.deepEqual(intelligenceForLevel(measured, "medium"), { value: 71, source: "aa", exact: false });
  assert.deepEqual(intelligenceForLevel(measured, "auto"), { value: 71, source: "aa", exact: false });
  assert.deepEqual(intelligenceForLevel(measured, undefined), { value: 71, source: "aa", exact: false });
  const catalogOnly = option(OPUS_5, { intelligence: 55 });
  assert.deepEqual(modelIntelligence(catalogOnly), { value: 55, source: "omp", exact: false });
  assert.deepEqual(intelligenceForLevel(catalogOnly, "low"), { value: 55, source: "omp", exact: false });
  assert.equal(intelligenceForLevel(option(OPUS_4_5), "high"), null);
  assert.equal(intelligenceForLevel(undefined, "high"), null);
});

// ─── Artificial Analysis rows ───────────────────────────────────────────────

const intelligence = await import("./model-intelligence.ts");

/** Hand-written from the OpenAPI spec: one row per model and effort, `evaluations.artificial_analysis_intelligence_index` is the score. */
const ROWS = [
  { name: "Claude Opus 5.6 (xhigh)", slug: "claude-opus-5-6", score: 71 },
  { name: "Claude Opus 5.6 (high)", slug: "claude-opus-5-6", score: 68 },
  { name: "Claude Opus 5.6 (medium)", slug: "claude-opus-5-6", score: 64 },
  { name: "Claude Opus 5.6 (low)", slug: "claude-opus-5-6", score: 58 },
  { name: "GLM-5.4 (max)", slug: "glm-5-4", score: 66 },
  { name: "GLM-5.4 (high)", slug: "glm-5-4", score: 61 },
  { name: "GLM-5.4 (Default Fallback)", slug: "glm-5-4", score: 59 },
  { name: "DeepSeek V4.1 Flash 1214 (non-reasoning)", slug: "deepseek-v4-1-flash-1214", score: 40 },
  { name: "DeepSeek V4.1 Flash 1214 (reasoning)", slug: "deepseek-v4-1-flash-1214", score: 55 },
  { name: "GPT-5.6 Sol (xhigh)", slug: "gpt-5-6-sol", score: 70 },
  { name: "GPT-5.6 Sol (Default Fallback)", slug: "gpt-5-6-sol", score: 62 },
  { name: "GPT-5.6 Sol Pro (high)", slug: "gpt-5-6-sol-pro", score: 72 },
  { name: "GLM-4.6 (Thinking)", slug: "glm-4-6", score: 58 },
  { name: "GLM-4.6 (non-reasoning)", slug: "glm-4-6", score: 30 },
  { name: "Llama 4 Maverick", slug: "llama-4-maverick", score: 39 },
  { name: "o3", slug: "o3", score: 50 },
  { name: "Llama 3.1 70B", slug: "llama-3-1-70b", score: 35 },
  { name: "Qwen3 8B", slug: "qwen3-8b", score: 30 },
];

test("rows match a model by normalized name or id, and their effort word becomes an omp level", () => {
  const opus = { id: "claude-opus-5-6", name: "Claude Opus 5.6", thinkingLevels: ["off", "low", "medium", "high", "xhigh"], defaultThinkingLevel: "high" };
  assert.deepEqual(intelligence.matchIntelligenceRows(ROWS, opus), { xhigh: 71, high: 68, medium: 64, low: 58 });
  // "max" is an effort; "Default Fallback" is the model's default level, but a row named for that effort wins.
  const glm = { id: "glm-5.4", name: "GLM-5.4", thinkingLevels: ["off", "high", "max"], defaultThinkingLevel: "high" };
  assert.deepEqual(intelligence.matchIntelligenceRows(ROWS, glm), { max: 66, high: 61 });
  assert.deepEqual(intelligence.matchIntelligenceRows(ROWS, { ...glm, thinkingLevels: ["off", "high", "medium", "max"], defaultThinkingLevel: "medium" }), { max: 66, high: 61, medium: 59 });
  // "non-reasoning" is off; a word that is no effort ("reasoning") is the default level.
  const deepseek = { id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214", thinkingLevels: ["off", "low", "medium", "high"], defaultThinkingLevel: "medium" };
  assert.deepEqual(intelligence.matchIntelligenceRows(ROWS, deepseek), { off: 40, medium: 55 });
  // A model that cannot think only has "off".
  const plain = { id: "llama-4-maverick", name: "Llama 4 Maverick", thinkingLevels: ["off"] };
  assert.deepEqual(intelligence.matchIntelligenceRows(ROWS, plain), { off: 39 });
});

test("an effort named beside another word counts, and an undated model gets its current snapshot", () => {
  const rows = [
    { name: "Claude Opus 5.6 (Low, Default Fallback)", slug: "claude-opus-5-6-low", score: 59 },
    { name: "Claude Opus 5.6 (Max, Default Fallback)", slug: "claude-opus-5-6", score: 65 },
    { name: "DeepSeek V4.1 Flash 1017 (Max)", slug: "deepseek-v4-1-flash-1017", score: 31 },
    { name: "DeepSeek V4.1 Flash 1214 (Low)", slug: "deepseek-v4-1-flash-low", score: 35 },
    { name: "DeepSeek V4.1 Flash 1214 (Max)", slug: "deepseek-v4-1-flash", score: 40 },
  ];
  const thinkingLevels = ["off", "low", "high", "max"];
  assert.deepEqual(intelligence.matchIntelligenceRows(rows, { id: "claude-opus-5-6", name: "Claude Opus 5.6", thinkingLevels, defaultThinkingLevel: "high" }), { low: 59, max: 65 });
  assert.deepEqual(intelligence.matchIntelligenceRows(rows, { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", thinkingLevels, defaultThinkingLevel: "high" }), { low: 35, max: 40 });
});

test("namespaced and suffixed ids match, and unknown models get nothing", () => {
  const openai = { id: "openai/gpt-5.6-sol", name: "GPT-5.6 Sol", thinkingLevels: ["off", "low", "medium", "high", "xhigh"], defaultThinkingLevel: "medium" };
  assert.deepEqual(intelligence.matchIntelligenceRows(ROWS, openai), { xhigh: 70, medium: 62 });
  const bedrock = { id: "global.anthropic.claude-opus-5-6", name: "Claude Opus 5.6 (global)", thinkingLevels: ["off", "high", "xhigh"], defaultThinkingLevel: "high" };
  assert.deepEqual(intelligence.matchIntelligenceRows(ROWS, bedrock), { xhigh: 71, high: 68 });
  const pro = { id: "openai/gpt-5.6-sol-pro", name: "GPT-5.6 Sol Pro", thinkingLevels: ["off", "high"], defaultThinkingLevel: "high" };
  assert.deepEqual(intelligence.matchIntelligenceRows(ROWS, pro), { high: 72 });
  const opus = { id: "claude-opus-5-6[1m]:thinking@20251101", name: "Claude Opus 5.6 (1M)", thinkingLevels: ["off", "low", "medium", "high", "xhigh"], defaultThinkingLevel: "high" };
  assert.deepEqual(intelligence.matchIntelligenceRows(ROWS, opus), { xhigh: 71, high: 68, medium: 64, low: 58 });
  assert.equal(intelligence.matchIntelligenceRows(ROWS, { id: "custom-model", name: "Custom" }), undefined);
  assert.equal(intelligence.matchIntelligenceRows(ROWS, { id: "gpt-5.6", name: "GPT-5.6" }), undefined);
});

test("a model whose id merely ends in another model's name is not that model", () => {
  // A tail counts only after a namespace separator, and the whole tail must be the measured name.
  assert.equal(intelligence.matchIntelligenceRows(ROWS, { id: "acme/nemo3", name: "Nemo 3" }), undefined);
  assert.equal(intelligence.matchIntelligenceRows(ROWS, { id: "hermes-4-llama-3.1-70b", name: "Hermes 4" }), undefined);
  assert.equal(intelligence.matchIntelligenceRows(ROWS, { id: "deepseek-r1-distill-qwen3-8b", name: "DeepSeek R1 Distill" }), undefined);
  // The measured models do, through such a namespace.
  assert.deepEqual(intelligence.matchIntelligenceRows(ROWS, { id: "openai/o3", name: "o3 (OpenAI)", thinkingLevels: ["off"] }), { off: 50 });
  assert.deepEqual(intelligence.matchIntelligenceRows(ROWS, { id: "meta/llama-3.1-70b", name: "Meta Llama", thinkingLevels: ["off"] }), { off: 35 });
});

test("a free-tier page becomes rows with a rounded score; an unmeasured index is skipped", () => {
  const rows = intelligence.parseIntelligenceRows({
    tier: "free",
    intelligence_index_version: 5.1,
    pagination: { page: 1, page_size: 200, total_pages: 1, has_more: false },
    data: [
      { id: "cd684ea4", name: "GLM-5.3 (Max)", slug: "glm-5-3", release_date: "2026-08-18", evaluations: { artificial_analysis_intelligence_index: 32, artificial_analysis_coding_index: null }, pricing: {}, performance: {}, performance_v3: null },
      { name: "GLM-5.3 (High)", slug: "glm-5-3", evaluations: { artificial_analysis_intelligence_index: 30.6 } },
      { name: "Unmeasured", slug: "unmeasured", evaluations: { artificial_analysis_intelligence_index: null } },
      { name: "Broken", slug: "broken" },
      "junk",
    ],
  });
  assert.deepEqual(rows, [
    { name: "GLM-5.3 (Max)", slug: "glm-5-3", score: 32 },
    { name: "GLM-5.3 (High)", slug: "glm-5-3", score: 31 },
  ]);
  assert.deepEqual(intelligence.parseIntelligenceRows({ data: "nope" }), []);
});

test("models.dev is reduced to provider → id → date, dropping malformed dates and providers without any", () => {
  assert.deepEqual(intelligence.reduceReleaseDates({
    anthropic: { name: "Anthropic", models: {
      "claude-opus-5-6": { id: "claude-opus-5-6", release_date: "2026-12-21" },
      "claude-3-haiku": { release_date: "2024-03" },
      bad: { release_date: "last week" },
      worse: { release_date: 20250101 },
    } },
    empty: { models: { a: { release_date: "nope" } } },
    notaprovider: 7,
  }), { anthropic: { "claude-opus-5-6": "2026-12-21", "claude-3-haiku": "2024-03" } });
});

// ─── The server store ───────────────────────────────────────────────────────

const MODELS_DEV = {
  anthropic: { name: "Anthropic", models: {
    "claude-opus-5-6": { id: "claude-opus-5-6", name: "Claude Opus 5.6", release_date: "2026-12-21" },
    "claude-opus-4-5": { id: "claude-opus-4-5", name: "Claude Opus 4.5", release_date: "2025-11-24" },
  } },
  zai: { name: "Z.ai", models: {
    "glm-5.4": { id: "glm-5.4", release_date: "2026-11-23" },
    "glm-4-32b-0414-128k": { id: "glm-4-32b-0414-128k", release_date: "2025-04-14" },
  } },
  "some-router": { models: { "glm-6": { release_date: "2027-01-15" } } },
};

/** The free endpoint's two pages, as the OpenAPI spec's example shapes them. */
const AA_PAGES = [
  { tier: "free", intelligence_index_version: 5.1, pagination: { page: 1, page_size: 200, total_pages: 2, has_more: true },
    data: ROWS.slice(0, 10).map((row) => ({ ...row, model_creator: null, evaluations: { artificial_analysis_intelligence_index: row.score, artificial_analysis_coding_index: null }, pricing: {}, performance: {}, performance_v3: null })) },
  { tier: "free", intelligence_index_version: 5.1, pagination: { page: 2, page_size: 200, total_pages: 2, has_more: false }, data: ROWS.slice(10).map((row) => ({ ...row, evaluations: { artificial_analysis_intelligence_index: row.score } })) },
];

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/**
 * A fresh agent dir with nothing fetched yet. `respond(url)` replaces what every fetch answers (HTTP 500 until a test sets it).
 */
function freshServer(t) {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-model-intel-"));
  const previous = { dir: process.env.PI_CODING_AGENT_DIR, key: process.env.AA_API_KEY, fetch: globalThis.fetch, state: globalThis.__ompWebModelIntelligence, warn: console.warn };
  const server = { dir, calls: [], warnings: [] };
  let respond = () => json({}, 500);
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.AA_API_KEY;
  globalThis.__ompWebModelIntelligence = undefined;
  console.warn = (message) => server.warnings.push(message);
  globalThis.fetch = async (url, init = {}) => {
    server.calls.push({ url: String(url), apiKey: init.headers?.["x-api-key"] });
    return respond(String(url));
  };
  t.after(() => {
    for (const [name, value] of Object.entries({ PI_CODING_AGENT_DIR: previous.dir, AA_API_KEY: previous.key })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    globalThis.fetch = previous.fetch;
    globalThis.__ompWebModelIntelligence = previous.state;
    console.warn = previous.warn;
    rmSync(dir, { recursive: true, force: true });
  });
  return { ...server, respond: (handler) => { respond = handler; } };
}

/** Everything both sources answer when they are up. */
function everythingIsUp(url) {
  if (url === "https://models.dev/api.json") return json(MODELS_DEV);
  const page = /^https:\/\/artificialanalysis\.ai\/api\/v2\/language\/models\/free\?page=(\d+)$/.exec(url);
  return page && AA_PAGES[Number(page[1]) - 1] ? json(AA_PAGES[Number(page[1]) - 1]) : json({ error: "not found" }, 404);
}

const MODELS = {
  models: {},
  modelList: [
    { id: "glm-4-32b-0414-128k", name: "GLM-4-32B-0414-128K", provider: "zai", thinkingLevels: ["off", "low", "high"], defaultThinkingLevel: "high", intelligence: 23 },
    { id: "claude-opus-5-6", name: "Claude Opus 5.6", provider: "anthropic", thinkingLevels: ["off", "low", "medium", "high", "xhigh"], defaultThinkingLevel: "high", revision: "5.6.0" },
    { id: "claude-opus-4-5", name: "Claude Opus 4.5", provider: "anthropic", thinkingLevels: ["off", "low", "medium", "high", "xhigh"], defaultThinkingLevel: "high", revision: "4.5.0" },
    { id: "glm-5.4", name: "GLM-5.4", provider: "zai", thinkingLevels: ["off", "high", "max"], defaultThinkingLevel: "high", revision: "5.4.0" },
    { id: "glm-6", name: "GLM-6", provider: "custom-router", revision: "6.0.0" },
  ],
  defaultModel: null,
  thinkingLevels: {},
};

test("the model list still answers, ordered, when both sources are down; a failed fetch is not retried at once", async (t) => {
  const { calls, warnings } = freshServer(t);
  const first = intelligence.withModelIntelligence(MODELS);
  assert.deepEqual(first.modelList.map((model) => model.id), ["glm-6", "claude-opus-5-6", "glm-5.4", "claude-opus-4-5", "glm-4-32b-0414-128k"]);
  assert.ok(first.modelList.every((model) => model.releaseDate === undefined && model.intelligenceByLevel === undefined));
  assert.equal(first.modelList[4].intelligence, 23);
  assert.equal(calls.length, 0, "nothing was waited for");
  // Nothing waited for the network: the fetch runs in the background.
  await intelligence.settleModelIntelligence();
  assert.deepEqual(calls.map((call) => call.url), ["https://models.dev/api.json"], "no key, so Artificial Analysis is not asked");
  assert.deepEqual(warnings, ["[omp-web] models.dev release dates unavailable: models.dev returned HTTP 500"]);
  intelligence.withModelIntelligence(MODELS);
  await intelligence.settleModelIntelligence();
  assert.equal(calls.length, 1);
});

test("a finished fetch shows in the next answer, is kept on disk, and is not repeated within a day", async (t) => {
  const { dir, calls, respond } = freshServer(t);
  process.env.AA_API_KEY = "env-key-123";
  respond(everythingIsUp);
  assert.ok(intelligence.withModelIntelligence(MODELS).modelList.every((model) => model.releaseDate === undefined));
  await intelligence.settleModelIntelligence();
  assert.deepEqual(calls.map((call) => [call.url, call.apiKey]), [
    ["https://models.dev/api.json", undefined],
    ["https://artificialanalysis.ai/api/v2/language/models/free?page=1", "env-key-123"],
    ["https://artificialanalysis.ai/api/v2/language/models/free?page=2", "env-key-123"],
  ]);

  const next = intelligence.withModelIntelligence(MODELS).modelList;
  assert.deepEqual(next.map((model) => [model.id, model.releaseDate, model.intelligenceByLevel]), [
    // The same id under any provider dates a model its own provider lacks (the router's glm-6).
    ["glm-6", "2027-01-15", undefined],
    ["claude-opus-5-6", "2026-12-21", { xhigh: 71, high: 68, medium: 64, low: 58 }],
    ["glm-5.4", "2026-11-23", { max: 66, high: 61 }],
    ["claude-opus-4-5", "2025-11-24", undefined],
    ["glm-4-32b-0414-128k", "2025-04-14", undefined],
  ]);
  assert.equal(calls.length, 3, "fresh data is served from memory");

  const stored = JSON.parse(readFileSync(join(dir, "omp-web", "model-release-dates.json"), "utf8"));
  assert.deepEqual(stored.data.anthropic, { "claude-opus-5-6": "2026-12-21", "claude-opus-4-5": "2025-11-24" });
  const scores = JSON.parse(readFileSync(join(dir, "omp-web", "model-intelligence.json"), "utf8"));
  assert.equal(scores.data.length, ROWS.length);
  assert.equal(JSON.stringify(scores).includes("env-key-123"), false);

  // A restart: the files answer at once and nothing is fetched again today.
  globalThis.__ompWebModelIntelligence = undefined;
  const restarted = intelligence.withModelIntelligence(MODELS).modelList;
  assert.equal(restarted[1].releaseDate, "2026-12-21");
  assert.deepEqual(restarted[2].intelligenceByLevel, { max: 66, high: 61 });
  await intelligence.settleModelIntelligence();
  assert.equal(calls.length, 3);
});

test("a stale table is refreshed and replaced; an unreachable source leaves the old one in use", async (t) => {
  const { dir, respond } = freshServer(t);
  mkdirSync(join(dir, "omp-web"));
  writeFileSync(join(dir, "omp-web", "model-release-dates.json"), JSON.stringify({ fetchedAt: Date.now() - 2 * 24 * 60 * 60 * 1000, data: { anthropic: { "claude-opus-5-6": "2026-01-01" } } }));
  const opusDate = () => intelligence.withModelIntelligence(MODELS).modelList.find((model) => model.id === "claude-opus-5-6").releaseDate;
  assert.equal(opusDate(), "2026-01-01", "the stale date is used meanwhile");
  await intelligence.settleModelIntelligence();
  assert.equal(opusDate(), "2026-01-01", "a failed refresh keeps the stale table");

  // An hour later the retry succeeds.
  globalThis.__ompWebModelIntelligence.releaseDates.lastAttemptAt = Date.now() - 60 * 60 * 1000 - 1;
  respond(everythingIsUp);
  intelligence.withModelIntelligence(MODELS);
  await intelligence.settleModelIntelligence();
  assert.equal(opusDate(), "2026-12-21");
});

test("the key stays on the server: the status, the model list and the key route never echo it", async (t) => {
  const { dir, calls, respond } = freshServer(t);
  const { isOmpSecretFile } = await import("./file-access.ts");
  const route = await import("../app/api/models/intelligence-key/route.ts");
  const key = "sk-live-AA-SECRET-7f3a";
  const put = (body) => route.PUT(new Request("http://localhost/api/models/intelligence-key", { method: "PUT", body: JSON.stringify(body) }));

  assert.deepEqual(await (await route.GET()).json(), { keySet: false, source: null, scores: false });

  respond(everythingIsUp);
  const saved = await (await put({ key: `  ${key}  ` })).json();
  // The save waited for the score fetch: the answer carries its outcome and the count.
  assert.deepEqual(saved, { keySet: true, source: "settings", scores: true, refresh: { state: "ok", models: ROWS.length } });
  assert.equal(calls.at(-1)?.apiKey, key, "the saved key is used, trimmed");
  assert.equal(readFileSync(join(dir, "omp-web", "aa-api-key.json"), "utf8"), `${JSON.stringify({ key })}\n`);
  const modelList = JSON.stringify(intelligence.withModelIntelligence(MODELS));
  await intelligence.settleModelIntelligence();
  for (const text of [
    JSON.stringify(saved),
    JSON.stringify(await (await route.GET()).json()),
    modelList,
    readFileSync(join(dir, "omp-web", "model-intelligence.json"), "utf8"),
  ]) {
    assert.equal(text.includes(key), false, text);
  }
  assert.deepEqual(await (await route.GET()).json(), { keySet: true, source: "settings", scores: true });
  assert.equal(isOmpSecretFile(join(dir, "omp-web", "aa-api-key.json")), true, "agents cannot read the key through the file API");
  assert.equal(isOmpSecretFile(join(dir, "omp-web", "model-intelligence.json")), false, "the fetched scores stay viewable");

  assert.deepEqual(await (await put({ key: "" })).json(), { keySet: false, source: null, scores: true });
  assert.equal(existsSync(join(dir, "omp-web", "aa-api-key.json")), false);
  assert.equal(intelligence.readIntelligenceKey(), null);
  assert.equal((await put({})).status, 400);
  assert.equal((await put({ key: "x".repeat(300) })).status, 400);
  // A key the x-api-key header cannot carry is refused before fetch can throw it back.
  for (const bad of ["sk-live\u201cquote", "sk-live\nnext", "sk live", "sk-live\u0000null"]) {
    assert.equal((await put({ key: bad })).status, 400, JSON.stringify(bad));
  }
});

test("an invalid key in AA_API_KEY is ignored like an unset one", async (t) => {
  const { calls } = freshServer(t);
  process.env.AA_API_KEY = "sk-live\u201csmart-quote";
  assert.equal(intelligence.readIntelligenceKey(), null);
  assert.deepEqual(intelligence.intelligenceKeyStatus(), { keySet: false, source: null, scores: false });
  await intelligence.settleModelIntelligence();
  assert.ok(calls.every((call) => call.url === "https://models.dev/api.json"));
});

test("a rejected key answers 'rejected'; a fetch error logs its name, never the message that can echo the key", async (t) => {
  const { calls, respond, warnings } = freshServer(t);
  const route = await import("../app/api/models/intelligence-key/route.ts");
  const put = (body) => route.PUT(new Request("http://localhost/api/models/intelligence-key", { method: "PUT", body: JSON.stringify(body) }));
  const key = "sk-live-REJECTED-SECRET-123";

  respond(() => json({ error: "invalid api key" }, 401));
  assert.deepEqual(await (await put({ key })).json(), { keySet: true, source: "settings", scores: false, refresh: { state: "rejected" } });
  assert.equal(calls.at(-1)?.apiKey, key);

  respond(() => { throw new TypeError(`Header 'x-api-key' has invalid value: '${key}'`); });
  assert.deepEqual(await (await put({ key })).json(), { keySet: true, source: "settings", scores: false, refresh: { state: "failed" } });
  assert.equal(warnings.join("\n").includes(key), false, warnings.join("\n"));
  assert.ok(warnings.some((line) => line === "[omp-web] Artificial Analysis scores unavailable: TypeError"), warnings.join("\n"));
});

test("a save answers 'loading' when the score fetch outlasts the wait, and the fetch still lands", async (t) => {
  const { respond } = freshServer(t);
  const route = await import("../app/api/models/intelligence-key/route.ts");
  const put = (body) => route.PUT(new Request("http://localhost/api/models/intelligence-key", { method: "PUT", body: JSON.stringify(body) }));
  let release;
  respond((url) => {
    if (url === "https://models.dev/api.json") return json(MODELS_DEV);
    if (url.endsWith("page=1")) return new Promise((resolve) => { release = () => resolve(json(AA_PAGES[0])); });
    return json(AA_PAGES[1]);
  });
  const started = Date.now();
  const answer = await (await put({ key: "sk-live-slow-key" })).json();
  assert.ok(Date.now() - started >= 7_900, "waited its 8 s before answering");
  assert.deepEqual(answer, { keySet: true, source: "settings", scores: false, refresh: { state: "loading" } });
  release();
  await intelligence.settleModelIntelligence();
  assert.deepEqual(intelligence.intelligenceKeyStatus(), { keySet: true, source: "settings", scores: true });
});

test("dates are found under a namespaced or suffixed id", async (t) => {
  const { respond } = freshServer(t);
  respond(everythingIsUp);
  intelligence.withModelIntelligence({ models: {}, modelList: [], defaultModel: null, thinkingLevels: {} });
  await intelligence.settleModelIntelligence();
  const listed = intelligence.withModelIntelligence({
    models: {},
    defaultModel: null,
    thinkingLevels: {},
    modelList: [
      { id: "claude-opus-5-6[1m]", name: "Claude Opus 5.6 (1M)", provider: "anthropic" },
      { id: "claude-opus-5-6:thinking", name: "Claude Opus 5.6 Thinking", provider: "anthropic" },
      { id: "claude-opus-5-6@20261101", name: "Claude Opus 5.6 Dated", provider: "anthropic" },
      { id: "anthropic/claude-opus-4-5", name: "Claude Opus 4.5", provider: "openrouter" },
    ],
  }).modelList;
  const dateOf = (id) => listed.find((model) => model.id === id).releaseDate;
  assert.equal(dateOf("claude-opus-5-6[1m]"), "2026-12-21");
  assert.equal(dateOf("claude-opus-5-6:thinking"), "2026-12-21");
  assert.equal(dateOf("claude-opus-5-6@20261101"), "2026-12-21");
  assert.equal(dateOf("anthropic/claude-opus-4-5"), "2025-11-24");
});

test("an undated model joins its lineage's dated revisions; a revision newer than all of them goes on top", async (t) => {
  const { respond } = freshServer(t);
  respond(everythingIsUp);
  intelligence.withModelIntelligence({ models: {}, modelList: [], defaultModel: null, thinkingLevels: {} });
  await intelligence.settleModelIntelligence();
  const opus = { class: "claude", family: "opus" };
  const listed = intelligence.withModelIntelligence({
    models: {},
    defaultModel: null,
    thinkingLevels: {},
    modelList: [
      { id: "claude-opus-5-6", name: "Claude Opus 5.6", provider: "anthropic", revision: "5.6.0", identity: opus },
      { id: "claude-opus-4-5", name: "Claude Opus 4.5", provider: "anthropic", revision: "4.5.0", identity: opus },
      { id: "claude-opus-6", name: "Claude Opus 6", provider: "anthropic", revision: "6.0.0", identity: opus },
      { id: "claude-opus-5-7", name: "Claude Opus 5.7", provider: "anthropic", revision: "5.7.0", identity: opus },
      { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic", revision: "4.6.0", identity: opus },
      { id: "claude-opus-3-0", name: "Claude Opus 3", provider: "anthropic", revision: "3.0.0", identity: opus },
      { id: "glm-5.4", name: "GLM-5.4", provider: "zai", revision: "5.4.0", identity: { class: "glm" } },
      { id: "mystery-9", name: "Mystery 9", provider: "other", revision: "9.0.0" },
    ],
  }).modelList;
  assert.deepEqual(listed.map((model) => [model.id, model.releaseDate]), [
    ["claude-opus-6", "2026-12-21"],
    ["claude-opus-5-7", "2026-12-21"],
    ["claude-opus-5-6", "2026-12-21"],
    ["glm-5.4", "2026-11-23"],
    ["claude-opus-4-6", "2025-11-24"],
    ["claude-opus-4-5", "2025-11-24"],
    // No dated lower revision (or no lineage at all): undated, last.
    ["mystery-9", undefined],
    ["claude-opus-3-0", undefined],
  ]);
});

test("a lower revision of the same class and family never sorts above a higher one", async (t) => {
  const { respond } = freshServer(t);
  respond((url) => {
    if (url !== "https://models.dev/api.json") return json({}, 404);
    return json({
      // A listing date later than the model's release: opencode-go lists glm-5.3-fast on 2026-12-20.
      "opencode-go": { models: { "glm-5.4": { release_date: "2026-12-03" }, "glm-5.3-fast": { release_date: "2026-12-20" } } },
      zai: { models: {
        "glm-5.4": { release_date: "2026-11-23" },
        "glm-5.3-flashx-legal": { release_date: "2026-09-20" },
        "glm-5.3-flashx": { release_date: "2026-09-18" },
        "glm-5.3-flash": { release_date: "2026-08-26" },
        "glm-5.3": { release_date: "2026-08-14" },
      } },
      anthropic: { models: {
        "claude-fable-5-2": { release_date: "2027-01-05" },
        "claude-opus-5-5": { release_date: "2026-01-01" },
      } },
      other: { models: { "mystery-1": { release_date: "2027-02-01" } } },
    });
  });
  intelligence.withModelIntelligence({ models: {}, modelList: [], defaultModel: null, thinkingLevels: {} });
  await intelligence.settleModelIntelligence();
  const glm = { class: "glm" };
  const listed = intelligence.withModelIntelligence({
    models: {},
    defaultModel: null,
    thinkingLevels: {},
    modelList: [
      { id: "glm-5.3-fast", name: "GLM-5.3-Fast", provider: "opencode-go", revision: "5.3.0", identity: glm },
      { id: "glm-5.3", name: "GLM-5.3", provider: "zai", revision: "5.3.0", identity: glm },
      { id: "glm-5.4", name: "GLM-5.4", provider: "opencode-go", revision: "5.4.0", identity: glm },
      { id: "glm-5.3-flash", name: "GLM-5.3-Flash", provider: "zai", revision: "5.3.0", identity: glm },
      { id: "glm-5.4", name: "GLM-5.4", provider: "zai", revision: "5.4.0", identity: glm },
      { id: "glm-5.3-flashx-legal", name: "GLM-5.3-FlashX-Legal", provider: "zai", revision: "5.3.0", identity: glm },
      { id: "glm-5.3-flashx", name: "GLM-5.3-FlashX", provider: "zai", revision: "5.3.0", identity: glm },
      // Same class, another family: Fable 5.2 may stay above Opus 5.5.
      { id: "claude-fable-5-2", name: "Claude Fable 5.2", provider: "anthropic", revision: "5.2.0", identity: { class: "claude", family: "fable" } },
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic", revision: "5.5.0", identity: { class: "claude", family: "opus" } },
      // No class: untouched.
      { id: "mystery-1", name: "Mystery 1", provider: "other", revision: "1.0.0" },
    ],
  }).modelList;
  assert.deepEqual(listed.map((model) => [`${model.provider}:${model.id}`, model.releaseDate]), [
    ["other:mystery-1", "2027-02-01"],
    ["anthropic:claude-fable-5-2", "2027-01-05"],
    ["opencode-go:glm-5.4", "2026-12-03"],
    ["zai:glm-5.4", "2026-11-23"],
    // Pulled down from its listing date 2026-12-20 to the earliest higher revision's date.
    ["opencode-go:glm-5.3-fast", "2026-11-23"],
    ["zai:glm-5.3-flashx-legal", "2026-09-20"],
    ["zai:glm-5.3-flashx", "2026-09-18"],
    ["zai:glm-5.3-flash", "2026-08-26"],
    ["zai:glm-5.3", "2026-08-14"],
    ["anthropic:claude-opus-5-5", "2026-01-01"],
  ]);
});
