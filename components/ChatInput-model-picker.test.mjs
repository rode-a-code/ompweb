import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
const { cleanup, render, screen } = await import("@testing-library/react/pure.js");
const { default: userEvent } = await import("@testing-library/user-event");
const { ModelPickerPanel } = await import("./ChatInput-model-picker.tsx");
const { costLine } = await import("./ChatInput-model-options.ts");
const { translate } = await import("@/lib/i18n");

afterEach(cleanup);

const MODELS = [
  { provider: "anthropic", modelId: "claude-opus-5-6", name: "Claude Opus 5.6" },
  { provider: "anthropic", modelId: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
  { provider: "zai", modelId: "glm-5.4", name: "GLM-5.4" },
  { provider: "zai", modelId: "glm-5.3-flash", name: "GLM-5.3 Flash" },
];

function mount(extra = {}) {
  const picked = [];
  function Picker() {
    const [query, setQuery] = React.useState("");
    const inputRef = React.useRef(null);
    return React.createElement(ModelPickerPanel, {
      modelOptions: MODELS,
      filteredModelOptions: MODELS.filter((model) => model.modelId.includes(query)),
      currentModel: { provider: "anthropic", modelId: "claude-sonnet-5-6" },
      modelSearchQuery: query,
      onSearchQueryChange: setQuery,
      searchInputRef: inputRef,
      isMobile: false,
      onSelectModel: (provider, modelId) => picked.push(`${provider}/${modelId}`),
      ...extra,
    });
  }
  render(React.createElement(Picker));
  return picked;
}
const focused = () => document.activeElement.textContent;

test("typing then Enter picks the first match, arrows step from the search box row by row", async () => {
  const user = userEvent.setup();
  const picked = mount();
  await user.type(screen.getByRole("searchbox"), "glm{Enter}");
  assert.deepEqual(picked, ["zai/glm-5.4"]);
  await user.keyboard("{ArrowDown}");
  assert.match(focused(), /GLM-5\.4/);
  await user.keyboard("{ArrowDown}{ArrowDown}");
  assert.match(focused(), /GLM-5\.3 Flash/, "stops at the last row");
  await user.keyboard("{Enter}");
  assert.equal(picked.at(-1), "zai/glm-5.3-flash");
  await user.keyboard("{ArrowUp}{ArrowUp}");
  assert.equal(document.activeElement, screen.getByRole("searchbox"));
});

/** The lines under each row's name. */
const costLines = () => [...document.querySelectorAll(".picker-row-cost")].map((line) => line.textContent);

test("a priced model's row says what its first message costs and how it stands; the footer says once that these are estimates", async () => {
  const costs = new Map([
    ["anthropic:claude-sonnet-5-6", { first: 0.06, step: 0.06, fresh: 1.1, cached: true, verdict: { kind: "base" } }],
    ["anthropic:claude-opus-5-6", { first: 0.55, step: 0.03, fresh: 0.55, cached: false, verdict: { kind: "from", step: 18 } }],
    ["zai:glm-5.3-flash", { first: 0.002, step: 0.001, fresh: 0.002, cached: false, verdict: { kind: "until", step: 7 } }],
  ]);
  const user = userEvent.setup();
  const picked = mount({ modelCosts: costs });
  // The text of a line, as the rows spell it.
  const sonnet = costs.get("anthropic:claude-sonnet-5-6");
  assert.equal(costLine(translate, sonnet, true), "First $0.06 · Current model");
  assert.equal(costLine(translate, sonnet, false), "First $0.06 · Used so far");
  assert.equal(costLine(translate, { ...costs.get("anthropic:claude-opus-5-6"), verdict: { kind: "never" } }, false), "First $0.55 · Not cheaper");
  assert.equal(costLine(translate, { ...costs.get("anthropic:claude-opus-5-6"), verdict: { kind: "now" } }, false), "First $0.55 · Cheaper right away");
  assert.equal(costLine(translate, costs.get("zai:glm-5.3-flash"), false), "First <$0.01 · Cheaper up to step 7");
  assert.equal(costLine(translate, { first: null, step: null, fresh: null, cached: false, verdict: { kind: "tooLong" } }, false), "Chat too long for this model");
  assert.equal(costLine(translate, { first: 0.2, step: 0.2, fresh: 0.2, cached: false, verdict: null }, false), "First $0.20");
  assert.equal(costLine(translate, undefined, false), null);
  // The current provider's pane: the cost line is part of the row's name.
  assert.equal(screen.getByRole("menuitemradio", { name: "Claude Sonnet 5.6 First $0.06 · Current model" }).getAttribute("aria-checked"), "true");
  assert.equal(screen.getByRole("menuitemradio", { name: "Claude Opus 5.6 First $0.55 · Cheaper from step 18" }).getAttribute("aria-checked"), "false");
  assert.equal(document.querySelector(".picker-panel-footer").textContent, "Costs are estimates at API prices for this chat.");
  // Also in search results, across providers; a model the comparison does not know keeps one line.
  await user.type(screen.getByRole("searchbox"), "5");
  assert.deepEqual(costLines(), ["First $0.55 · Cheaper from step 18", "First $0.06 · Current model", "First <$0.01 · Cheaper up to step 7"]);
  assert.equal(screen.getByRole("menuitemradio", { name: /^GLM-5\.4/ }).querySelector(".picker-row-cost"), null);
  // The arrows still walk the rows, one line or two, and Enter picks.
  await user.keyboard("{ArrowDown}");
  assert.match(focused(), /^Claude Opus 5\.6/);
  await user.keyboard("{ArrowDown}{ArrowDown}");
  assert.match(focused(), /^GLM-5\.4/);
  await user.keyboard("{ArrowDown}{Enter}");
  assert.equal(picked.at(-1), "zai/glm-5.3-flash");
});

test("without a comparison the rows keep one line and the footer says nothing about costs", async () => {
  mount();
  assert.deepEqual(costLines(), []);
  assert.equal(document.querySelector(".picker-panel-footer"), null);
});

test("without a search Enter picks nothing, Down starts at the current model, Left and Right change panes", async () => {
  const user = userEvent.setup();
  const picked = mount();
  await user.click(screen.getByRole("searchbox"));
  await user.keyboard("{Enter}");
  assert.deepEqual(picked, []);
  await user.keyboard("{ArrowDown}");
  assert.match(focused(), /Claude Sonnet 5\.6/);
  await user.keyboard("{ArrowLeft}");
  assert.match(focused(), /anthropic/);
  await user.keyboard("{ArrowDown}{Enter}{ArrowRight}");
  assert.match(focused(), /GLM-5\.4/, "the chosen provider's models");
});
