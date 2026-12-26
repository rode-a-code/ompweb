import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { act, createElement } from "react";
const { cleanup, fireEvent, render, within } = await import("@testing-library/react/pure.js");
const { LoadTimingsSection, loadTimingSteps } = await import("./LoadTimingsSection");
const { SettingsConfig } = await import("./SettingsConfig");
const { translate } = await import("../lib/i18n/index.tsx");
const { stubPhone } = await import("../tests/mobile-viewport.mjs");

const noop = () => {};
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 25)));

const settingsProps = {
  activeTab: "general",
  toolCallsDefaultCollapsed: false, onToolCallsDefaultCollapsedChange: noop,
  hideToolActivity: false, onHideToolActivityChange: noop, keepAgentComments: false, onKeepAgentCommentsChange: noop,
  expandThinkingByDefault: false, onExpandThinkingByDefaultChange: noop, onHideThinkingBlockChange: noop,
  providerUsageVisible: false, onProviderUsageVisibleChange: noop,
  scopeNativeSelectAll: false, onScopeNativeSelectAllChange: noop,
  openUrlAutomatically: false, onOpenUrlAutomaticallyChange: noop,
  cwd: null, remoteHost: false, sessionId: null,
  onModelsSaved: noop, onPluginsReloaded: noop,
  appUpdate: null, onRefreshAppUpdate: async () => null,
  onRequestAppUpdate: noop, onSelectTab: noop, onClose: noop,
};

function makeRecord(overrides = {}) {
  return {
    version: 1,
    kind: "app",
    serverAt: 1_700_000_000_000,
    complete: true,
    durationMs: 1234,
    phases: { requestMs: 20, loadMs: 300 },
    routes: [{
      route: "sessions",
      startMs: 0,
      durationMs: 150,
      waitMs: 100,
      downloadMs: 40,
      transferBytes: 500,
      server: [{ span: "host-list", ms: 120 }, { span: "serialise", ms: 3 }],
    }],
    marks: [{ mark: "list-cached", atMs: 5 }, { mark: "list-live", atMs: 200 }],
    ...overrides,
  };
}

function stubFetch(t, state = { records: [] }) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("/api/load-timings")) {
      if (state.fail) return Response.json({ error: "boom" }, { status: 500 });
      return Response.json({ records: state.records });
    }
    return Response.json({});
  };
  t.after(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });
}

test("loadTimingSteps lists marks, route timings, server spans and phases longest first", () => {
  const steps = loadTimingSteps(makeRecord());
  assert.deepEqual(steps.map((step) => [step.label, step.ms]), [
    ["load", 300],
    ["list-live", 200],
    ["sessions", 150],
    ["sessions host-list", 120],
    ["sessions wait", 100],
    ["sessions download", 40],
    ["request", 20],
    ["list-cached", 5],
    ["sessions serialise", 3],
  ]);
  for (let index = 1; index < steps.length; index += 1) {
    assert.ok(steps[index - 1].ms >= steps[index].ms, "steps are sorted by time");
  }
});

test("the section shows the last 10 loads with their total and sorted steps", async (t) => {
  const records = Array.from({ length: 12 }, (_, index) => makeRecord({
    serverAt: 1_700_000_000_000 + index,
    durationMs: 100 + index,
    kind: index % 2 === 0 ? "app" : "session",
    marks: [{ mark: index % 2 === 0 ? "list-live" : "transcript-live", atMs: 50 }],
    routes: [],
    phases: {},
  }));
  stubFetch(t, { records });
  const { container } = render(createElement(LoadTimingsSection));
  await settle();

  const page = within(container);
  for (let index = 0; index < 10; index += 1) {
    assert.ok(page.getByText(translate("settingsConfig.loadTimingsTotal", { ms: `${100 + index} ms` })), `record ${index} shown`);
  }
  assert.equal(page.queryByText(translate("settingsConfig.loadTimingsTotal", { ms: "110 ms" })), null, "the 11th load is not shown");
  assert.equal(page.queryByText(translate("settingsConfig.loadTimingsTotal", { ms: "111 ms" })), null, "the 12th load is not shown");
  assert.equal(page.getAllByRole("list").length, 10);
});

test("each load renders its steps sorted by time and Copy copies the list", async (t) => {
  let copied = null;
  const previousClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text) => { copied = text; } },
  });
  t.after(() => {
    if (previousClipboard) Object.defineProperty(globalThis.navigator, "clipboard", previousClipboard);
    else delete globalThis.navigator.clipboard;
  });
  stubFetch(t, { records: [makeRecord()] });
  const { container } = render(createElement(LoadTimingsSection));
  await settle();
  const page = within(container);

  const list = page.getByRole("list");
  const items = within(list).getAllByRole("listitem");
  const values = items.map((item) => {
    const spans = item.querySelectorAll("span");
    return { label: spans[0].textContent, ms: Number(spans[1].textContent.replace(" ms", "")) };
  });
  assert.deepEqual(values.map((value) => value.label), [
    "load", "list-live", "sessions", "sessions host-list", "sessions wait", "sessions download", "request", "list-cached", "sessions serialise",
  ]);
  for (let index = 1; index < values.length; index += 1) {
    assert.ok(values[index - 1].ms >= values[index].ms, "rendered steps are sorted by time");
  }

  fireEvent.click(page.getByRole("button", { name: translate("settingsConfig.loadTimingsCopy") }));
  await settle();
  assert.ok(copied, "Copy wrote to the clipboard");
  assert.match(copied, /App load — 1234 ms \(complete\)/);
  const lines = copied.split("\n");
  assert.ok(lines.indexOf("  load: 300 ms") < lines.indexOf("  list-live: 200 ms"));
  assert.ok(lines.indexOf("  list-live: 200 ms") < lines.indexOf("  sessions: 150 ms"));
  assert.ok(lines.indexOf("  sessions: 150 ms") < lines.indexOf("  sessions host-list: 120 ms"));
});

test("the section shows empty and failed states", async (t) => {
  const state = { records: [], fail: false };
  stubFetch(t, state);
  const first = render(createElement(LoadTimingsSection));
  await settle();
  assert.ok(within(first.container).getByText(translate("settingsConfig.loadTimingsEmpty")));
  first.unmount();

  state.fail = true;
  const second = render(createElement(LoadTimingsSection));
  await settle();
  assert.ok(within(second.container).getByText(translate("settingsConfig.loadTimingsLoadFailed")));
});

test("the Settings section sits next to the session-cache controls and is searchable", async (t) => {
  stubFetch(t, { records: [makeRecord()] });
  const { container } = render(createElement(SettingsConfig, settingsProps));
  await settle();
  const card = container.querySelector('[data-search-id="load-timings"]');
  assert.ok(card, "load timings setting card rendered");
  assert.ok(within(card).getByText(translate("settingsConfig.loadTimings")));
  assert.ok(within(card).getByText(translate("settingsConfig.loadTimingsTotal", { ms: "1234 ms" })));
  const cacheCard = container.querySelector('[data-search-id="session-cache"]');
  assert.ok(cacheCard, "session cache setting still rendered");
  assert.ok(cacheCard.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING, "load timings follows the session-cache controls");

  const search = within(container).getByRole("textbox", { name: translate("settingsConfig.searchPlaceholder") });
  fireEvent.change(search, { target: { value: "load timings" } });
  await settle();
  assert.ok(within(container).getByRole("button", { name: new RegExp(translate("settingsConfig.loadTimings")) }));
});

test("the section fits a 360 px phone viewport", async (t) => {
  const phone = stubPhone({ width: 360, height: 800 });
  t.after(() => phone.restore());
  stubFetch(t, { records: [makeRecord(), makeRecord({ kind: "session", durationMs: 987, complete: false, marks: [{ mark: "transcript-live", atMs: 900 }] })] });
  const { container } = render(createElement(SettingsConfig, settingsProps));
  await settle();

  const card = container.querySelector('[data-search-id="load-timings"]');
  assert.ok(card, "section rendered at phone width");
  const block = card.querySelector(".settings-card-block");
  assert.ok(block, "the section is a full-width settings block");
  assert.equal(Number.parseFloat(block.style.minWidth), 0);
  assert.equal(block.style.width, "100%");
  assert.ok(within(block).getByRole("button", { name: translate("settingsConfig.loadTimingsCopy") }));
  assert.ok(within(block).getByText(translate("settingsConfig.loadTimingsTotal", { ms: "1234 ms" })));
  assert.ok(within(block).getByText(translate("settingsConfig.loadTimingsIncomplete")));

  for (const element of block.querySelectorAll("*")) {
    const width = element.style.width;
    if (width.endsWith("px")) assert.ok(Number.parseFloat(width) <= 360, `element wider than 360 px: ${width}`);
  }
  const rows = block.querySelectorAll("li");
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.equal(Number.parseFloat(row.style.minWidth), 0);
    assert.equal(row.style.justifyContent, "space-between");
  }
  const labels = [...block.querySelectorAll("li > span:first-child")];
  assert.ok(labels.length > 0);
  for (const label of labels) {
    const wrap = label.style.overflowWrap || label.style.getPropertyValue("overflow-wrap") || label.style.wordBreak;
    assert.ok(wrap === "anywhere" || wrap === "break-word", `step label wraps: ${wrap}`);
  }

  // The card stacks the block below its title/description instead of squeezing it beside them.
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(css, /\.settings-card:has\(> \.settings-card-control > \.settings-card-block\)\s*\{[^}]*flex-direction:\s*column/);
});
