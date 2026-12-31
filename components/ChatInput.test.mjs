import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";

const { ChatInput, ModelErrorBanner, filterModelOptions } = await import("./ChatInput.tsx");
const { setDraft, clearDraft } = await import("@/lib/draft-store");

test("provider-defined reasoning levels appear once in the trigger", () => {
  for (const thinkingLevel of ["ultra", "ultrathink-extended", "constructor"]) {
    const html = renderToStaticMarkup(React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      onThinkingLevelChange() {},
      configuredThinkingLevel: thinkingLevel,
      isStreaming: false,
    }));
    const dom = new JSDOM(html);
    try {
      const trigger = dom.window.document.querySelector(".composer-thinking-control > button");
      assert.equal(trigger.textContent, `Fixed: ${thinkingLevel}`);
      assert.ok(trigger.getAttribute("aria-label").endsWith(`: ${thinkingLevel}`));
    } finally {
      dom.window.close();
    }
  }
});

test("shows Queue instead of Stop for typed text during a run", () => {
  const draftKey = "chat-input-queue-action-test";
  setDraft(draftKey, { value: "Continue after the current run", images: [], files: [] });
  try {
    const html = renderToStaticMarkup(
      React.createElement(ChatInput, {
        async onSend() { return { status: "accepted" }; },
        onAbort() {},
        onFollowUp() {},
        isStreaming: true,
        draftKey,
      }),
    );

    assert.match(html, />(Queue|chatInput\.queue)</);
    assert.match(html, /title="(Queue this message after the agent finishes|chatInput\.queueMessage)"/);
    assert.doesNotMatch(html, />(Stop|chatInput\.stop)</);
  } finally {
    clearDraft(draftKey);
  }
});

test("renders the upstream model error", () => {
  const html = renderToStaticMarkup(
    React.createElement(ModelErrorBanner, {
      error: "Invalid models.json schema:\nproviders.custom.models.0.id must not be empty",
    }),
  );

  assert.match(html, /role="alert"/);
  // en.json is assembled from locale parts; before assembly the key renders as-is.
  assert.match(html, /(Model error|chatInput\.modelError)/);
  assert.match(html, /providers\.custom\.models\.0\.id must not be empty/);
});

test("does not render an empty model error", () => {
  assert.equal(renderToStaticMarkup(React.createElement(ModelErrorBanner, { error: null })), "");
});

test("formats structured Claude low-priority state in the browser locale", () => {
  const resetsAtSec = Math.floor(Date.now() / 1000) + 3_600;
  const time = new Date(resetsAtSec * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const html = renderToStaticMarkup(
    React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      isStreaming: false,
      usageLimit: { stage: "low_priority", resetsAtSec, allowanceLeftPercent: 62 },
    }),
  );
  assert.match(html, new RegExp(`low priority until ${time.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")} · 62% left`));
});

test("formats every Claude usage-limit stage", () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const shortReset = nowSec + 3_600;
  const longReset = nowSec + 86_400;
  const shortTime = new Date(shortReset * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const longTime = new Date(longReset * 1000).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
  const rows = [
    [{ stage: "low_priority", resetsAtSec: shortReset }, `low priority until ${shortTime}`],
    [{ stage: "wrap_up", extraUsage: false }, "limit reached · wrapping up"],
    [{ stage: "wrap_up", resetsAtSec: shortReset, extraUsage: false }, `limit reached · wrapping up · resets ${shortTime}`],
    [{ stage: "wrap_up", extraUsage: true }, "limit reached · wrap-up, then extra usage"],
    [{ stage: "low_priority", resetsAtSec: longReset }, `low priority until ${longTime}`],
  ];
  for (const [usageLimit, label] of rows) {
    const html = renderToStaticMarkup(
      React.createElement(ChatInput, { async onSend() { return { status: "accepted" }; }, isStreaming: false, usageLimit }),
    );
    assert.ok(html.includes(label), `${JSON.stringify(usageLimit)} should render ${label}`);
  }
});

test("never renders a null percentage, an invalid date, or a past reset clock", () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const pastSec = nowSec - 3_600;
  const rows = [
    { stage: "low_priority", resetsAtSec: nowSec + 3_600, allowanceLeftPercent: null },
    { stage: "low_priority", resetsAtSec: nowSec + 3_600, allowanceLeftPercent: Number.NaN },
    { stage: "low_priority", resetsAtSec: null, allowanceLeftPercent: 62 },
    { stage: "low_priority", resetsAtSec: undefined, allowanceLeftPercent: 62 },
    { stage: "low_priority", resetsAtSec: null },
    { stage: "low_priority", resetsAtSec: pastSec, allowanceLeftPercent: 62 },
    { stage: "wrap_up", resetsAtSec: null, extraUsage: false },
    { stage: "wrap_up", resetsAtSec: pastSec, extraUsage: false },
  ];
  for (const usageLimit of rows) {
    const html = renderToStaticMarkup(
      React.createElement(ChatInput, { async onSend() { return { status: "accepted" }; }, isStreaming: false, usageLimit }),
    );
    const label = `${JSON.stringify(usageLimit)} -> ${html}`;
    // "null" / "NaN" / "Invalid Date" reaching the label is the bug this pins:
    // every one of them is a value the user would plan their session around.
    assert.ok(!html.includes("Invalid Date"), `invalid date rendered: ${label}`);
    assert.ok(!html.includes("null%"), `null percentage rendered: ${label}`);
    assert.ok(!html.includes("NaN%"), `NaN percentage rendered: ${label}`);
    // A reset already in the past must not render a plausible wrong clock.
    if (usageLimit.resetsAtSec === pastSec) {
      assert.ok(!html.includes(new Date(pastSec * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })),
        `past reset clock rendered: ${label}`);
    }
  }
  // The allowance is still worth showing when the reset time is unusable.
  assert.match(
    renderToStaticMarkup(
      React.createElement(ChatInput, {
        async onSend() { return { status: "accepted" }; },
        isStreaming: false,
        usageLimit: { stage: "low_priority", resetsAtSec: null, allowanceLeftPercent: 62 },
      }),
    ),
    /low priority · 62% left/,
  );
  // ...and something is still shown when neither is usable.
  assert.match(
    renderToStaticMarkup(
      React.createElement(ChatInput, {
        async onSend() { return { status: "accepted" }; },
        isStreaming: false,
        usageLimit: { stage: "low_priority", resetsAtSec: null },
      }),
    ),
    /class="composer-usage-limit-badge"[^>]*>low priority</,
  );
});

test("shows the Slow toggle only when omp reports /slow applies, pressed when enabled", () => {
  const render = (props) => renderToStaticMarkup(
    React.createElement(ChatInput, { async onSend() { return { status: "accepted" }; }, isStreaming: false, onSlowModeChange() {}, ...props }),
  );
  // Older omp omits the field; an unsupported model reports false.
  for (const props of [{}, { slowModeSupported: false, slowModeEnabled: true }]) {
    assert.doesNotMatch(render(props), /composer-slow-control/);
  }
  assert.match(
    render({ slowModeSupported: true, slowModeEnabled: true }),
    /<button[^>]*class="composer-slow-control"[^>]*aria-pressed="true"/,
  );
});

test("keeps the model selector visible when a model error leaves no options", () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      onAbort() {},
      onModelChange() {},
      isStreaming: false,
      modelError: "Invalid models.json schema",
      modelList: [],
      modelNames: {},
    }),
  );

  assert.match(html, />(No models|chatInput\.noModels)</);
  assert.match(html, /title="(No available models|chatInput\.noAvailableModels)"/);
});


test("renders goal, planning, and advisor indicators at the composer", () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      onAbort() {},
      onModelChange() {},
      isStreaming: false,
      model: { provider: "test", modelId: "model" },
      modelList: [{ provider: "test", modelId: "model", id: "model", name: "Test model" }],
      modelNames: {},
      goalControls: { goal: { id: "g", objective: "Ship the active goal bar", status: "active", tokensUsed: 0, timeUsedSeconds: 0 }, collapsed: false, busy: false, confirmingDrop: false, local: true },
      activePlan: { objective: "Plan the implementation" },
      advisorEnabled: true,
      onAdvisorChange() {},
    }),
  );

  assert.match(html, /Ship the active goal bar/);
  assert.match(html, /(Planning in progress|chatInput\.planningInProgress)/);
  // The advisor toggle moved into the plus menu: no pressed toggle inline,
  // but the plus trigger renders for the same props.
  assert.doesNotMatch(html, /aria-pressed="true"/);
  assert.match(html, /aria-label="(More actions|chatInput\.plusMenu)"/);
});

test("shows the advisor thunder indicator with the reviewing model and reasoning", () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      onAbort() {},
      isStreaming: true,
      advisorActive: true,
      advisorModel: { name: "GPT-5.6 Luna", reasoning: "xhigh" },
    }),
  );

  assert.match(html, /aria-label="[^"]*GPT-5\.6 Luna[^"]*xhigh[^"]*"/);
});

test("filters model options by display name, identifier, and provider", () => {
  const options = [
    { provider: "OpenAI", modelId: "gpt-5.2", name: "GPT-5.2" },
    { provider: "Anthropic", modelId: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
  ];

  assert.deepEqual(filterModelOptions(options, "sonnet", "en"), [options[1]]);
  assert.deepEqual(filterModelOptions(options, "5.2", "en"), [options[0]]);
  assert.deepEqual(filterModelOptions(options, "OPENAI", "en"), [options[0]]);
  assert.equal(filterModelOptions(options, "   ", "en"), options);
});

test("shows the Intelligence Index for the selected model and thinking level beside the thinking level", () => {
  const glm = { provider: "zai", modelId: "glm-5.4", id: "glm-5.4", name: "GLM-5.4", thinkingLevels: ["off", "high", "max"], intelligence: 44, intelligenceByLevel: { max: 66, high: 61 } };
  const base = {
    async onSend() { return { status: "accepted" }; },
    onAbort() {},
    onModelChange() {},
    onThinkingLevelChange() {},
    isStreaming: false,
    modelNames: {},
    model: { provider: "zai", modelId: "glm-5.4" },
  };
  const index = (modelList, props) => {
    const html = renderToStaticMarkup(React.createElement(ChatInput, { ...base, modelList, ...props }));
    const label = /aria-label="((?:Artificial Analysis Intelligence Index|omp catalog score)[^"]*)"/.exec(html)?.[1];
    return label && { label, html };
  };

  const measured = index([glm], { configuredThinkingLevel: "high" });
  assert.equal(measured.label, "Artificial Analysis Intelligence Index: 61 at high thinking");
  assert.match(measured.html, /<span aria-hidden="true">61<\/span>/);
  // A level Artificial Analysis did not measure: the model's best, named as another level's, not this one's.
  assert.equal(index([glm], { configuredThinkingLevel: "low", availableThinkingLevels: ["off", "low", "high", "max"] }).label, "Artificial Analysis Intelligence Index: 66 at another thinking level, not at low");
  assert.equal(index([glm], { configuredThinkingLevel: "auto" }).label, "Artificial Analysis Intelligence Index: 66 for the model");
  // "Level: high" and "Auto: high": the number belongs to the level the label names.
  assert.equal(index([glm], { configuredThinkingLevel: undefined, observedThinkingLevel: "high" }).label, "Artificial Analysis Intelligence Index: 61 at high thinking");
  assert.equal(index([glm], { configuredThinkingLevel: "auto", observedThinkingLevel: "high" }).label, "Artificial Analysis Intelligence Index: 61 at high thinking");
  assert.equal(index([glm], { configuredThinkingLevel: "max", observedThinkingLevel: "high" }).label, "Artificial Analysis Intelligence Index: 66 at max thinking");
  // Only omp's single score is known: it is omp's catalog score for the model, not an Artificial Analysis index.
  const { ...catalogOnly } = glm;
  delete catalogOnly.intelligenceByLevel;
  assert.equal(index([catalogOnly], { configuredThinkingLevel: "auto" }).label, "omp catalog score for this model: 44");
  assert.equal(index([catalogOnly], { configuredThinkingLevel: "high" }).label, "omp catalog score for this model: 44");
  // Unknown: nothing.
  assert.equal(index([{ ...glm, intelligence: undefined, intelligenceByLevel: undefined }], { configuredThinkingLevel: "high" }), undefined);
});

test("the picker shows scores, tells same-named models apart, credits Artificial Analysis, and ranks search hits across providers", async () => {
  const { ModelPickerPanel } = await import("./ChatInput-model-picker.tsx");
  const { searchModelOptions } = await import("./ChatInput-model-options.ts");
  const options = [
    { provider: "zai", modelId: "glm-5.4", name: "GLM-5.4", releaseDate: "2026-11-23", intelligenceByLevel: { high: 61, max: 66 } },
    { provider: "anthropic", modelId: "claude-opus-5-6", name: "Claude Opus 5.6", releaseDate: "2026-12-21", intelligence: 68 },
    { provider: "anthropic", modelId: "claude-opus-4-5-20251101", name: "Claude Opus 4.5", releaseDate: "2025-11-24" },
    { provider: "anthropic", modelId: "claude-opus-4-5", name: "Claude Opus 4.5", releaseDate: "2025-11-24" },
    { provider: "opus-hub", modelId: "glm-6", name: "GLM-6", releaseDate: "2027-01-01" },
  ];
  const render = (props) => renderToStaticMarkup(React.createElement(ModelPickerPanel, {
    modelOptions: options, filteredModelOptions: options, modelSearchQuery: "", onSearchQueryChange() {}, onSelectModel() {}, ...props,
  }));

  // The current provider's pane: the dated snapshot and the plain id differ by their tail.
  const pane = render({ currentModel: { provider: "anthropic", modelId: "claude-opus-5-6" } });
  // omp's own catalog score says so; Artificial Analysis is credited for its per-level index only.
  assert.match(pane, /aria-label="omp catalog score for this model: 68"/);
  assert.match(pane, /Claude Opus 4\.5<span[^>]*> · 20251101<\/span>/);
  assert.match(pane, /Claude Opus 4\.5<span[^>]*> · claude-opus-4-5<\/span>/);
  // Some model has Artificial Analysis scores: the credit line names it with a link.
  assert.match(pane, /<a href="https:\/\/artificialanalysis\.ai\/"[^>]*>Artificial Analysis<\/a>/);
  const glmSearch = render({ modelSearchQuery: "glm", filteredModelOptions: searchModelOptions(options, "glm", "en") });
  assert.match(glmSearch, /aria-label="Artificial Analysis Intelligence Index: 66"/);

  // Search: a name/id match outranks a provider-only match even when the provider-only model is newer.
  const results = searchModelOptions(options, "opus", "en");
  const search = render({ modelSearchQuery: "opus", filteredModelOptions: results });
  assert.equal(search.includes("picker-group-label"), false);
  const order = ["Claude Opus 5.6", "Claude Opus 4.5", "GLM-6", "opus-hub"].map((text) => search.indexOf(text));
  assert.ok(order.every((position) => position >= 0) && order.join() === [...order].sort((a, b) => a - b).join(), `order: ${order}`);
  assert.ok(search.indexOf('href="https://artificialanalysis.ai/"') > search.indexOf("GLM-6"), "the credit line follows the rows");
});

test("renders single queued prompt in compact bar", () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      onAbort() {},
      isStreaming: true,
      queuedMessages: {
        followUp: ["First follow-up task"],
        steering: [],
        messageOrigins: {
          followUp: [{
            v: 1, kind: "session", sentAt: "2026-11-15T12:41:00.000Z",
            session: {
              id: "source", name: "Build session", hostId: "local", hostLabel: "This machine",
              tool: "send_to_session", delivery: "followUp",
            },
          }],
          steering: [],
        },
      },
    }),
  );

  assert.match(html, /First follow-up task/);
  assert.match(html, /\[From Build session\]/);
  assert.match(html, />(Edit|chatInput\.queuedEdit)</);
  assert.match(html, />(Delete|chatInput\.queuedDelete)</);
  assert.match(html, />(Steer|chatInput\.queuedSteerAction)</);
});

const WAKEUP_QUEUED_TEXT = "[Wake-up you set for yourself on 2026-12-30 at 19:31, due 2026-12-30T23:50:00+01:00. Sent by omp-web, not typed by the user.]\n\nCheck the deploy";
const WAKEUP_QUEUED_ORIGIN = { v: 1, kind: "wakeup", sentAt: "2026-12-30T18:31:00.000Z", wakeup: { id: "w1", dueAt: "2026-12-30T23:50:00+01:00", setAt: new Date(2026, 11, 30, 19, 31).toISOString() } };

test("a queued wake-up chip uses the wake-up wording and never the bracketed header", () => {
  const html = renderToStaticMarkup(React.createElement(ChatInput, {
    async onSend() { return { status: "accepted" }; },
    onAbort() {},
    isStreaming: true,
    queuedMessages: { followUp: [WAKEUP_QUEUED_TEXT], steering: [], messageOrigins: { followUp: [WAKEUP_QUEUED_ORIGIN], steering: [] } },
  }));
  assert.match(html, /Wake-up · /);
  assert.match(html, /Check the deploy/);
  assert.doesNotMatch(html, /\[Wake-up you set/);
});

test("a collapsed list of queued messages shows the first wake-up without its header", () => {
  const html = renderToStaticMarkup(React.createElement(ChatInput, {
    async onSend() { return { status: "accepted" }; },
    onAbort() {},
    isStreaming: true,
    queuedMessages: {
      followUp: [WAKEUP_QUEUED_TEXT, "ordinary follow-up"],
      steering: [],
      messageOrigins: { followUp: [WAKEUP_QUEUED_ORIGIN, null], steering: [] },
    },
  }));
  assert.match(html, /\(2\)/);
  assert.match(html, /Wake-up · /);
  assert.match(html, /Check the deploy/);
  assert.doesNotMatch(html, /\[Wake-up you set/);
});

test("keeps editing and deletion but hides Steer for a single queued steer", () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      onAbort() {},
      onPromoteQueuedToSteer() {},
      isStreaming: true,
      queuedMessages: {
        followUp: [],
        steering: ["Already prioritized task"],
      },
    }),
  );

  assert.match(html, /Already prioritized task/);
  assert.match(html, />(Edit|chatInput\.queuedEdit)</);
  assert.match(html, />(Delete|chatInput\.queuedDelete)</);
  assert.doesNotMatch(html, />(Steer|chatInput\.queuedSteerAction)</);
});

test("renders multiple queued prompts with count and expand action", () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      onAbort() {},
      isStreaming: true,
      queuedMessages: {
        followUp: ["First task", "Second task"],
        steering: ["Priority steer"],
      },
    }),
  );

  assert.match(html, /\(3\)/);
  assert.match(html, />(Show all queued prompts|Show all|chatInput\.expandQueued)</);
  assert.match(html, /First task/);
});

test("a queued steer whose outbox record the server has not confirmed shows the bubble's live state in the strip", () => {
  const now = Date.now();
  const held = {
    id: "held-steer", mode: "steer", message: "sent while offline", state: "sending", createdAt: now, local: true,
    stage: { phase: "waiting", since: now, tries: 1, reason: "offline", retryAt: now + 8000 },
  };
  const base = {
    async onSend() { return { status: "accepted" }; },
    onAbort() {},
    isStreaming: true,
    queuedMessages: { followUp: [], steering: ["sent while offline"] },
  };
  const html = renderToStaticMarkup(React.createElement(ChatInput, { ...base, heldMessages: [held] }));
  assert.match(html, /sent while offline/);
  assert.match(html, /data-queued-status/);
  assert.match(html, /No connection\. Trying again in 8 s \(try 2\)/);
  assert.match(html, />Try now</);
  assert.doesNotMatch(html, /role="status"/, "the held bubble owns the live region: the strip's copy is not announced again");

  // Once the server has it (no first-leg record any more), or nothing matches, the strip is as before.
  const confirmed = renderToStaticMarkup(React.createElement(ChatInput, { ...base, heldMessages: [{ ...held, local: false, state: "held" }] }));
  assert.doesNotMatch(confirmed, /data-queued-status/);
  assert.doesNotMatch(confirmed, /No connection|Try now/);
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(ChatInput, base)), /data-queued-status/);
  // The collapsed list shows the first entry's state the same way.
  const listed = renderToStaticMarkup(React.createElement(ChatInput, {
    ...base,
    queuedMessages: { followUp: ["first", "second"], steering: [] },
    heldMessages: [{ ...held, mode: "followUp", message: "first" }],
  }));
  assert.match(listed, /data-queued-status/);
  assert.match(listed, /No connection\. Trying again in 8 s \(try 2\)/);
});

test("a queued prompt whose unconfirmed outbox record failed shows Not sent and Retry in the strip", () => {
  const now = Date.now();
  const held = { id: "held-failed", mode: "followUp", message: "later", state: "failed", error: "Too large", createdAt: now, local: true };
  const html = renderToStaticMarkup(React.createElement(ChatInput, {
    async onSend() { return { status: "accepted" }; },
    onAbort() {},
    isStreaming: true,
    queuedMessages: { followUp: ["later"], steering: [] },
    heldMessages: [held],
    onRetryHeldMessage() {},
  }));
  assert.match(html, /data-queued-status/);
  assert.match(html, /Not sent: Too large/);
  assert.match(html, /aria-label="Retry sending this message"/);
});


test("nested model picker groups by provider and pins the current provider first", async () => {
  const { groupModelOptionsByProvider, orderProviderGroups } = await import("./ChatInput-model-picker.tsx");
  const options = [
    { provider: "anthropic", modelId: "claude", name: "Claude" },
    { provider: "openai", modelId: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
    { provider: "openai", modelId: "gpt-5.5", name: "GPT-5.5" },
    { provider: "pi", modelId: "pi-1", name: "Pi" },
  ];
  const grouped = groupModelOptionsByProvider(options);
  assert.deepEqual(grouped.map((g) => g.provider), ["anthropic", "openai", "pi"]);
  assert.equal(grouped[1].options.length, 2);

  const ordered = orderProviderGroups(grouped, "openai");
  assert.deepEqual(ordered.map((g) => g.provider), ["openai", "anthropic", "pi"]);
});

test("model picker panel renders providers rail, models pane, and Add Providers", async () => {
  const { ModelPickerPanel } = await import("./ChatInput-model-picker.tsx");
  const html = renderToStaticMarkup(
    React.createElement(ModelPickerPanel, {
      modelOptions: [
        { provider: "codex", modelId: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
        { provider: "codex", modelId: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
        { provider: "pi", modelId: "pi-1", name: "Pi One" },
      ],
      filteredModelOptions: [
        { provider: "codex", modelId: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
        { provider: "codex", modelId: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
        { provider: "pi", modelId: "pi-1", name: "Pi One" },
      ],
      currentModel: { provider: "codex", modelId: "gpt-5.6-sol" },
      modelSearchQuery: "",
      onSearchQueryChange() {},
      isMobile: false,
      onSelectModel() {},
      onOpenProviders() {},
    }),
  );

  assert.match(html, /picker-nested-providers/);
  assert.match(html, /picker-nested-models/);
  assert.match(html, /GPT-5\.6 Sol/);
  assert.match(html, /GPT-5\.6 Terra/);
  assert.match(html, />codex</);
  assert.match(html, />pi</);
  assert.match(html, />(Add Providers|chatInput\.addProviders)</);
});


test("exposes tool presets through the plus menu when a handler is provided", () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      onAbort() {},
      isStreaming: false,
      toolPreset: "full",
      onToolPresetChange() {},
    }),
  );

  // No inline preset trigger remains; the plus trigger carries the menu.
  assert.doesNotMatch(html, /aria-label="Change tool preset: full"/);
  assert.match(html, /aria-label="(More actions|chatInput\.plusMenu)"/);
  assert.match(html, /aria-haspopup="menu"/);
});

test("plus trigger renders without change handlers", () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      onAbort() {},
      isStreaming: false,
    }),
  );

  assert.doesNotMatch(html, /Change tool preset/);
  assert.match(html, /aria-label="(More actions|chatInput\.plusMenu)"/);
});

test("renders live status bar attached to the composer top edge when statusText is provided", () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      onAbort() {},
      isStreaming: true,
      statusText: "Waiting for model...",
    }),
  );

  assert.match(html, /role="status"/);
  assert.match(html, /Waiting for model\.\.\./);
  assert.match(html, /live-status-dot/);
});

test("omits live status bar when statusText is absent or null", () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      onAbort() {},
      isStreaming: false,
      statusText: null,
    }),
  );

  assert.doesNotMatch(html, /role="status"/);
  assert.doesNotMatch(html, /Waiting for model/);
});

test("renders both queued prompts and attached status bar together", () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      onAbort() {},
      isStreaming: true,
      statusText: "Waiting for model...",
      queuedMessages: {
        steer: [],
        followUp: ["Next prompt to run"],
      },
    }),
  );

  assert.match(html, /Next prompt to run/);
  assert.match(html, /Waiting for model\.\.\./);
  assert.match(html, /live-status-dot/);
});

test("renders retry banner with countdown when delayMs and startedAt are provided", () => {
  const now = Date.now();
  const html = renderToStaticMarkup(
    React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      retryInfo: {
        attempt: 2,
        maxAttempts: 5,
        delayMs: 10000,
        startedAt: now,
      },
    }),
  );

  assert.match(html, /Retrying \(2\/5\) in 10s…/);
});

/** The active-toolset badge (#356 item 2): plain text, like the plus menu's raw preset values. */
function renderToolset(props = {}) {
  const html = renderToStaticMarkup(
    React.createElement(ChatInput, {
      async onSend() { return { status: "accepted" }; },
      onToolPresetChange() {},
      isStreaming: false,
      ...props,
    }),
  );
  const dom = new JSDOM(html);
  const buttons = [...dom.window.document.querySelectorAll("button")];
  const badge = buttons.find((button) => button.textContent.startsWith("tools:"));
  const statuses = [...dom.window.document.querySelectorAll('[role="status"]')];
  const banner = statuses.find((node) => /only \d+ tools|no tools enabled|restrictedToolsBanner/.test(node.textContent));
  return { dom, badge, banner };
}

test("toolset badge is hidden by default in server markup", () => {
  for (const preset of ["full", "default", "none"]) {
    const { dom, badge, banner } = renderToolset({ toolPreset: preset });
    try {
      assert.equal(badge, undefined);
      assert.equal(banner, undefined);
    } finally {
      dom.window.close();
    }
  }
});

test("no toolset badge without a preset change handler", () => {
  const { dom, badge } = renderToolset({ toolPreset: "default", onToolPresetChange: undefined });
  try {
    assert.equal(badge, undefined);
  } finally {
    dom.window.close();
  }
});

test("restricted sessions get a persistent banner with a restore action", () => {
  const { dom, banner } = renderToolset({ sessionToolPreset: "default", onToolPresetChange() {} });
  try {
    assert.ok(banner, "a session spawned with the default preset must show the banner");
    assert.match(banner.textContent, /(This session runs with only 4 tools|chatInput\.restrictedToolsBanner)/);
    assert.match(banner.textContent, /(Restore full tools|chatInput\.restoreFullTools)/);
  } finally {
    dom.window.close();
  }
  const none = renderToolset({ sessionToolPreset: "none", onToolPresetChange() {} });
  try {
    assert.ok(none.banner, "a session spawned with no tools must show the banner");
    assert.match(none.banner.textContent, /(no tools enabled|chatInput\.restrictedToolsBannerNone)/);
  } finally {
    none.dom.window.close();
  }
});

test("no restricted banner for full sessions, unknown sessions, or a new full chat", () => {
  for (const props of [
    { sessionToolPreset: "full" },
    // Unknown existing session: the preference is for new sessions only, so no claim is made about this one.
    { toolPreset: "default" },
    { isNewSession: true, toolPreset: "full" },
  ]) {
    const { dom, banner } = renderToolset(props);
    try {
      assert.equal(banner, undefined, JSON.stringify(props));
    } finally {
      dom.window.close();
    }
  }
  const fresh = renderToolset({ isNewSession: true, toolPreset: "default" });
  try {
    assert.ok(fresh.banner, "a new chat that would spawn restricted must show the banner");
  } finally {
    fresh.dom.window.close();
  }
});
