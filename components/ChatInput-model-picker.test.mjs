import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
const { cleanup, render, screen } = await import("@testing-library/react/pure.js");
const { default: userEvent } = await import("@testing-library/user-event");
const { ModelPickerPanel } = await import("./ChatInput-model-picker.tsx");

afterEach(cleanup);

const MODELS = [
  { provider: "anthropic", modelId: "claude-opus-5-6", name: "Claude Opus 5.6" },
  { provider: "anthropic", modelId: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
  { provider: "zai", modelId: "glm-5.4", name: "GLM-5.4" },
  { provider: "zai", modelId: "glm-5.3-flash", name: "GLM-5.3 Flash" },
];

function mount() {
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
