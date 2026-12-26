import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { fakeIndexedDB } from "../tests/fake-indexeddb.mjs";
const { cleanup, fireEvent, render, within } = await import("@testing-library/react/pure.js");
const { SettingsConfig } = await import("./SettingsConfig");
const { getCachedContext, putCachedContext, sessionCacheEnabled, SESSION_CACHE_ENABLED_KEY } = await import("../lib/session-cache.ts");
const { translate } = await import("../lib/i18n/index.tsx");

const noop = () => {};
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 30)));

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

function setup(t) {
  const originalFetch = globalThis.fetch;
  const originalIdb = globalThis.indexedDB;
  globalThis.fetch = async () => Response.json({});
  globalThis.indexedDB = fakeIndexedDB();
  window.localStorage.removeItem(SESSION_CACHE_ENABLED_KEY);
  t.after(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    globalThis.indexedDB = originalIdb;
    window.localStorage.removeItem(SESSION_CACHE_ENABLED_KEY);
  });
}

const view = (sessionId) => ({
  sessionId, filePath: "/f.jsonl", tree: [], leafId: "e1",
  context: { messages: [{ role: "user", content: "hi", timestamp: 1 }], entryIds: ["e1"], thinkingLevel: "off", model: null },
});

test("the session cache switch is on by default and turning it off stops caching and removes what was saved", async (t) => {
  setup(t);
  await putCachedContext({ sessionId: "s1", data: view("s1") });
  const { container } = render(createElement(SettingsConfig, settingsProps));
  await settle();
  const toggle = within(container).getByRole("switch", { name: translate("settingsConfig.cacheSessions") });
  assert.equal(toggle.getAttribute("aria-checked"), "true");
  assert.equal(sessionCacheEnabled(), true);

  fireEvent.click(toggle);
  await settle();
  assert.equal(sessionCacheEnabled(), false);
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  window.localStorage.removeItem(SESSION_CACHE_ENABLED_KEY);
  assert.equal(await getCachedContext("s1"), null, "turning it off removes the saved transcripts");

  fireEvent.click(toggle);
  await settle();
  assert.equal(sessionCacheEnabled(), true, "and back on");
});

test("Clear cached sessions asks first, then empties the cache; cancelling keeps it", async (t) => {
  setup(t);
  await putCachedContext({ sessionId: "s1", data: view("s1") });
  await putCachedContext({ sessionId: "s2", data: view("s2") });
  const { container, baseElement } = render(createElement(SettingsConfig, settingsProps));
  await settle();
  const clear = within(container).getByRole("button", { name: translate("settingsConfig.cacheClear") });
  fireEvent.click(clear);
  await settle();
  const dialog = within(baseElement).getByRole("dialog");
  assert.ok(within(dialog).getByText(translate("settingsConfig.cacheClearConfirm")));

  fireEvent.click(within(dialog).getByRole("button", { name: translate("settingsConfig.cacheClearCancel") }));
  await settle();
  assert.ok(await getCachedContext("s1"), "cancel leaves the cache alone");

  fireEvent.click(clear);
  await settle();
  const again = within(baseElement).getByRole("dialog");
  fireEvent.click(within(again).getByRole("button", { name: translate("settingsConfig.cacheClearAction") }));
  await settle();
  assert.equal(await getCachedContext("s1"), null);
  assert.equal(await getCachedContext("s2"), null);
  assert.equal(within(baseElement).queryByRole("dialog"), null, "the dialog closes");
});

test("both cache settings turn up in the settings search", async (t) => {
  setup(t);
  const { container } = render(createElement(SettingsConfig, settingsProps));
  await settle();
  const search = within(container).getByRole("textbox", { name: translate("settingsConfig.searchPlaceholder") });
  fireEvent.change(search, { target: { value: "cached sessions" } });
  await settle();
  assert.ok(within(container).getByRole("button", { name: new RegExp(translate("settingsConfig.cacheClear")) }), "Clear cached sessions");
  fireEvent.change(search, { target: { value: "this device" } });
  await settle();
  assert.ok(within(container).getByRole("button", { name: new RegExp(translate("settingsConfig.cacheSessions")) }), "Cache sessions on this device");
});
