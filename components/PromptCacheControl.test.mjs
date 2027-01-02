import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";

const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react/pure.js");

const { PromptCacheControl } = await import("./PromptCacheControl.tsx");

const MINUTE = 60_000;

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

const entry = (expiresAt) => ({ kind: "entry", expiresAt });
const otherModel = (tokens = 100_000) => ({ kind: "otherModel", tokens });

/** $ per million tokens. */
const sonnet = { provider: "anthropic", modelId: "sonnet", name: "Sonnet 5.6", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };
const opus = { provider: "anthropic", modelId: "opus", name: "Opus 5.6", cost: { input: 5, output: 20, cacheRead: 0.5, cacheWrite: 6.25 } };
const haiku = { provider: "anthropic", modelId: "haiku", name: "Haiku 5.5", cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } };
const glm = { provider: "zai", modelId: "glm-5.4", name: "GLM 5.4", cost: { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 1 } };
const MODELS = [opus, sonnet, haiku, glm];

/** The chat: 100 000 tokens, growth 1 000, answer 1 000, answered by `base` with a live entry written 10 minutes ago. */
function stats({ base = sonnet, lifetime = 60 * MINUTE, age = 10 * MINUTE } = {}) {
  const key = `${base.provider}:${base.modelId}`;
  return {
    size: 100_000,
    base: { provider: base.provider, modelId: base.modelId },
    growth: 1_000,
    answer: 1_000,
    models: new Map([[key, { time: Date.now() - age, cached: 100_000, lifetime }]]),
    providerLifetimes: new Map(lifetime === null ? [] : [[base.provider, lifetime]]),
  };
}

const el = (info, extra = {}) => React.createElement(PromptCacheControl, {
  info, modelName: "Opus 5.6", isMobile: false, stats: stats(), models: MODELS, recentModels: ["anthropic:haiku"], selected: { provider: "anthropic", modelId: "opus" }, ...extra,
});
const chip = () => screen.queryByRole("button", { name: /Cached|Cache expired|Not cached/ });
const panel = () => screen.queryByRole("dialog", { name: "Prompt cache" });
const openPanel = () => fireEvent.click(chip());
/** Each row: its model's name, verdict and figures. */
const rows = () => [...panel().querySelectorAll(".prompt-cache-row")].map((row) => ({
  name: row.querySelector(".prompt-cache-row-name").textContent,
  verdict: row.querySelector(".prompt-cache-row-verdict")?.textContent ?? null,
  figures: [...row.querySelectorAll("b")].map((figure) => figure.lastChild.textContent),
  selected: row.getAttribute("data-active"),
}));
const notes = () => [...panel().querySelectorAll(".prompt-cache-note")].map((note) => note.textContent);

test("nothing renders without a cache answer", () => {
  const view = render(el(null));
  assert.equal(view.container.innerHTML, "");
  assert.equal(chip(), null);
});

test("an alive entry shows the minutes left; an expired one and another model's are warnings", () => {
  const view = render(el(entry(Date.now() + 41 * MINUTE - 1000)));
  assert.equal(chip().textContent, "Cached 41 min");
  assert.equal(chip().getAttribute("aria-label"), "Cached 41 min");
  assert.equal(chip().getAttribute("aria-haspopup"), "dialog");
  assert.ok(!chip().className.includes("is-cold"));

  view.rerender(el(entry(Date.now() - 1000)));
  assert.equal(chip().textContent, "Cache expired");
  assert.equal(chip().getAttribute("aria-label"), "Cache expired");
  assert.ok(chip().className.includes("is-cold"));

  view.rerender(el(otherModel()));
  assert.equal(chip().textContent, "Not cached");
  assert.ok(chip().className.includes("is-cold"));

  view.rerender(el(entry(Date.now() + MINUTE), { isMobile: true }));
  assert.ok(chip().className.includes("is-phone"));
});

test("the chip keeps its own clock: the minute turns and the entry expires without a new prop", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  render(el(entry(Date.now() + 41 * MINUTE + 30_000)));
  assert.equal(chip().textContent, "Cached 42 min");
  act(() => t.mock.timers.tick(30_000));
  assert.equal(chip().textContent, "Cached 41 min");
  act(() => t.mock.timers.tick(MINUTE));
  assert.equal(chip().textContent, "Cached 40 min");
  for (let minute = 0; minute < 40; minute++) act(() => t.mock.timers.tick(MINUTE));
  assert.equal(chip().textContent, "Cache expired");
});

test("while a run is active an entry past its time is not called expired", () => {
  const view = render(el(entry(Date.now() - 1000), { running: true }));
  assert.equal(chip(), null);
  view.rerender(el(entry(Date.now() + 5 * MINUTE), { running: true }));
  assert.equal(chip().textContent, "Cached 5 min");
  view.rerender(el(entry(Date.now() - 1000)));
  assert.equal(chip().textContent, "Cache expired");
});

test("a hidden tab's stale clock is corrected when the page is seen again", (t) => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  render(el(entry(now + 10 * MINUTE)));
  assert.equal(chip().textContent, "Cached 10 min");
  // The tab slept: its timers were throttled, but the time is gone all the same.
  act(() => {
    now += 9 * MINUTE;
    document.dispatchEvent(new window.Event("visibilitychange"));
  });
  assert.equal(chip().textContent, "Cached 1 min");
});

test("the open panel prices the next message with the selected model's figures and compares the models", () => {
  render(el(otherModel()));
  openPanel();
  assert.equal(chip().getAttribute("aria-expanded"), "true");
  assert.equal(document.activeElement, panel());
  assert.match(panel().textContent, /^Prompt cacheNot cached/);
  assert.match(panel().textContent, /Opus 5\.6 has no cached copy of this chat, so the next message sends all of it \(100k tokens\): about \$1\.03\./);
  // Hand-computed at API prices: Sonnet holds the chat, Opus would send it whole, Haiku too.
  assert.deepEqual(rows(), [
    { name: "Opus 5.6", verdict: "Not cheaper", figures: ["$1.03", "$0.08"], selected: "true" },
    { name: "Sonnet 5.6", verdict: "Used so far", figures: ["$0.05", "$0.05"], selected: "false" },
    { name: "Haiku 5.5", verdict: "Cheaper from step 6", figures: ["$0.21", "$0.02"], selected: "false" },
  ]);
  assert.match(panel().textContent, /First message/);
  assert.match(panel().textContent, /Each step after/);
  assert.deepEqual(notes(), ["After this message the chat is cached again.", "Estimate at API prices for this chat of 100k tokens, with an average answer."]);
  // A row's name says all of it.
  assert.equal(screen.getByRole("button", { name: "Haiku 5.5 Cheaper from step 6 First message $0.21 Each step after $0.02" }), panel().querySelectorAll(".prompt-cache-row")[2]);
});

test("the selected model's own entry: its figures in the sentence, its row the current model, and the time sentence", () => {
  const selected = { provider: "anthropic", modelId: "sonnet" };
  const view = render(el(entry(Date.now() + 41 * MINUTE), { selected, recentModels: ["anthropic:opus"], models: [sonnet, opus] }));
  openPanel();
  assert.match(panel().textContent, /Next message: about \$0\.05 with the cache, \$0\.62 without it\./);
  assert.deepEqual(rows(), [
    { name: "Sonnet 5.6", verdict: "Current model", figures: ["$0.05", "$0.05"], selected: "true" },
    { name: "Opus 5.6", verdict: "Not cheaper", figures: ["$1.03", "$0.08"], selected: "false" },
  ]);
  assert.match(panel().textContent, /It stays cached for about 41 min more\. Each message starts the time again\./);

  // Expiring while open switches the content in place.
  view.rerender(el(entry(Date.now() - MINUTE), { selected, recentModels: ["anthropic:opus"], models: [sonnet, opus], stats: stats({ age: 61 * MINUTE }) }));
  assert.match(panel().textContent, /^Prompt cacheCache expired/);
  assert.match(panel().textContent, /Next message: about \$0\.62\. The cache has expired, so the whole chat is sent again\./);
  assert.deepEqual(rows()[0].figures, ["$0.62", "$0.05"]);
  assert.match(panel().textContent, /After this message the chat is cached again\./);
});

test("a row picks its model as the picker does and closes the panel; the selected row only closes", () => {
  const picked = [];
  render(el(otherModel(), { onPickModel: (provider, modelId) => picked.push(`${provider}:${modelId}`) }));
  openPanel();
  fireEvent.click(screen.getByRole("button", { name: /Haiku 5\.5/ }));
  assert.deepEqual(picked, ["anthropic:haiku"]);
  assert.equal(panel(), null);
  assert.equal(chip().getAttribute("aria-expanded"), "false");

  openPanel();
  fireEvent.click(screen.getByRole("button", { name: /Opus 5\.6/ }));
  assert.deepEqual(picked, ["anthropic:haiku"]);
  assert.equal(panel(), null);
});

test("without a pick the rows only tell: they are disabled", () => {
  render(el(otherModel()));
  openPanel();
  assert.deepEqual([...panel().querySelectorAll(".prompt-cache-row")].map((row) => row.disabled), [true, true, true]);
});

test("a base that records no lifetime is counted as 30 minutes, and says so", () => {
  render(el(otherModel(), { stats: stats({ base: glm, lifetime: null }) }));
  openPanel();
  assert.deepEqual(rows()[1], { name: "GLM 5.4", verdict: "Used so far", figures: ["$0.02", "$0.02"], selected: "false" });
  assert.deepEqual(notes(), ["After this message the chat is cached again.", "Estimate at API prices for this chat of 100k tokens, with an average answer.", "GLM 5.4 doesn't say how long it keeps a chat cached; counted as 30 min."]);
});

test("without a price for the selected model the sentence has no numbers and the table is left out", () => {
  const free = { provider: "anthropic", modelId: "free", name: "Free" };
  const view = render(el(otherModel(), { models: [...MODELS, free], selected: { provider: "anthropic", modelId: "free" }, modelName: "Free" }));
  openPanel();
  assert.match(panel().textContent, /Free has no cached copy of this chat, so the next message sends all of it \(100k tokens\)\./);
  assert.equal(panel().querySelector(".prompt-cache-table"), null);
  assert.doesNotMatch(panel().textContent, /Estimate at API prices/);

  view.rerender(el(entry(Date.now() + 41 * MINUTE), { models: [...MODELS, free], selected: { provider: "anthropic", modelId: "free" }, modelName: "Free" }));
  assert.match(panel().textContent, /The next message reuses the cached chat\./);
  assert.equal(panel().querySelector(".prompt-cache-table"), null);
  assert.match(panel().textContent, /It stays cached for about 41 min more\./);

  view.rerender(el(entry(Date.now() - MINUTE), { models: [...MODELS, free], selected: { provider: "anthropic", modelId: "free" }, modelName: "Free", stats: stats({ age: 61 * MINUTE }) }));
  assert.match(panel().textContent, /The cache has expired, so the next message sends the whole chat again\./);
});

test("an entry of the table that expires while the panel is open changes the numbers", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  // The base's entry has half a minute left.
  render(el(otherModel(), { stats: stats({ age: 59.5 * MINUTE }) }));
  openPanel();
  assert.deepEqual(rows().slice(1).map((row) => [row.verdict, ...row.figures]), [["Used so far", "$0.05", "$0.05"], ["Cheaper from step 6", "$0.21", "$0.02"]]);
  act(() => t.mock.timers.tick(31_000));
  assert.deepEqual(rows().slice(1).map((row) => [row.verdict, ...row.figures]), [["Used so far", "$0.62", "$0.05"], ["Cheaper right away", "$0.21", "$0.02"]]);
});

test("while a run is active the base's entry counts past its time", () => {
  render(el(otherModel(), { stats: stats({ age: 61 * MINUTE }), running: true }));
  openPanel();
  assert.deepEqual(rows()[1].figures, ["$0.05", "$0.05"]);
});

test("Escape closes the panel and hands the focus back; so does a click outside", () => {
  const field = document.body.appendChild(document.createElement("textarea"));
  field.focus();
  render(el(entry(Date.now() + 41 * MINUTE)));
  openPanel();
  assert.equal(document.activeElement, panel());
  fireEvent.keyDown(panel(), { key: "Escape" });
  assert.equal(panel(), null);
  assert.equal(chip().getAttribute("aria-expanded"), "false");
  assert.equal(document.activeElement, field);

  fireEvent.click(chip());
  assert.ok(panel());
  fireEvent.mouseDown(document.body);
  assert.equal(panel(), null);

  // The chip toggles too.
  fireEvent.click(chip());
  assert.ok(panel());
  fireEvent.click(chip());
  assert.equal(panel(), null);
});

test("the composer is told when the panel opens and can close it", () => {
  const opens = [];
  const handle = { current: null };
  render(el(entry(Date.now() + 41 * MINUTE), { onOpenChange: (open) => opens.push(open), ref: handle }));
  fireEvent.click(chip());
  assert.deepEqual(opens, [true]);
  act(() => handle.current.close());
  assert.equal(panel(), null);
  assert.deepEqual(opens, [true, false]);
});

test("a panel opened long after the chip's entry expired compares at the time it opens", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000_000 });
  // The base's entry outlives the selected model's by 30 minutes; both are gone when the panel opens.
  render(el(entry(Date.now() + MINUTE), { stats: stats({ age: 29 * MINUTE }) }));
  act(() => t.mock.timers.tick(MINUTE));
  assert.equal(chip().textContent, "Cache expired");
  act(() => t.mock.timers.tick(120 * MINUTE));
  openPanel();
  const base = rows().find((row) => row.verdict === "Used so far");
  assert.deepEqual(base.figures, ["$0.62", "$0.05"]);
});

test("a selected model that cannot hold the chat says so, and the table stays to pick another", () => {
  render(el(otherModel(), { models: [{ ...opus, contextWindow: 50_000 }, sonnet, haiku] }));
  openPanel();
  assert.equal(panel().querySelector("p").textContent, "Chat too long for this model");
  assert.deepEqual(rows().map((row) => row.figures.length), [0, 2, 2]);
  assert.ok(!notes().some((note) => note.includes("cached again")));
});
