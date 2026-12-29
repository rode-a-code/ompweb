import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
const { cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react/pure.js");
const { SettingsConfig } = await import("./SettingsConfig");

const noop = () => {};
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

const settingsProps = {
  activeTab: "system",
  toolCallsDefaultCollapsed: false, onToolCallsDefaultCollapsedChange: noop,
  hideToolActivity: false, onHideToolActivityChange: noop, processDetails: "auto", onProcessDetailsChange: noop,
  expandThinkingByDefault: false, onExpandThinkingByDefaultChange: noop, onHideThinkingBlockChange: noop,
  providerUsageVisible: false, onProviderUsageVisibleChange: noop,
  scopeNativeSelectAll: false, onScopeNativeSelectAllChange: noop,
  openUrlAutomatically: false, onOpenUrlAutomaticallyChange: noop,
  cwd: null, remoteHost: false, sessionId: null,
  onModelsSaved: noop, onPluginsReloaded: noop,
  appUpdate: null, onRefreshAppUpdate: async () => null,
  onRequestAppUpdate: noop, onSelectTab: noop, onClose: noop,
};

/** `get` answers the settings load; each PUT waits until the test releases it. */
function fakeSettings(t, get) {
  const puts = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== "/api/web-settings") return Response.json({});
    if (init?.method === "PUT") {
      const { promise, resolve } = Promise.withResolvers();
      puts.push({ body: init.body, release: () => resolve(Response.json({})) });
      return promise;
    }
    return get();
  };
  t.after(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });
  return puts;
}

test("sidebar preferences are independent and do not write server settings", async (t) => {
  const puts = fakeSettings(t, () => Response.json({}));
  const changes = [];
  const { container } = render(createElement(SettingsConfig, {
    ...settingsProps, activeTab: "general",
    hostResourcesVisible: true, onHostResourcesVisibleChange: value => changes.push(["resources", value]),
    hideTabsWithSidebar: false, onHideTabsWithSidebarChange: value => changes.push(["tabs", value]),
  }));
  await settle();
  for (const name of ["Host resources", "Hide tabs when the sidebar is open"]) {
    fireEvent.click(within(container).getByRole("switch", { name }));
  }
  assert.deepEqual(changes, [["resources", false], ["tabs", true]]);
  assert.equal(puts.length, 0);
});

test("Process details is a select of the three preferences; the settings search finds it under its new name", async (t) => {
  fakeSettings(t, () => Response.json({}));
  const changes = [];
  const { container } = render(createElement(SettingsConfig, {
    ...settingsProps, activeTab: "general", processDetails: "auto", onProcessDetailsChange: (value) => changes.push(value),
  }));
  await settle();
  const select = within(container).getByRole("combobox", { name: "Process details" });
  assert.equal(select.textContent, "Show while working, then minimize");
  assert.equal(within(container).queryByRole("switch", { name: "Keep agent comments visible after a turn" }), null);
  fireEvent.click(select);
  const list = await waitFor(() => within(document.body).getByRole("listbox"));
  assert.deepEqual(within(list).getAllByRole("option").map((option) => option.textContent), [
    "Show while working, then minimize",
    "Always minimized",
    "Always shown",
  ]);
  for (const name of ["Always shown", "Always minimized", "Show while working, then minimize"]) {
    const option = within(within(document.body).getByRole("listbox")).getByRole("option", { name, exact: true });
    fireEvent.pointerDown(option, { pointerType: "mouse" });
    fireEvent.click(option);
    await settle();
    fireEvent.click(select);
    await waitFor(() => within(document.body).getByRole("listbox"));
  }
  assert.deepEqual(changes, ["shown", "minimized", "auto"]);

  // The search knows the setting by its new name and description, not the old toggle's.
  fireEvent.change(within(container).getByPlaceholderText("Search settings..."), { target: { value: "process details" } });
  const cards = within(container).getAllByRole("button").filter((button) => button.classList.contains("settings-card"));
  assert.ok(cards.some((card) => card.textContent.includes("Process details") && card.textContent.includes("Minimize process details")));
  assert.equal(cards.some((card) => card.textContent.includes("Keep agent comments")), false);
});

// Two overlapping PUTs can resolve out of order and leave the UI showing the
// opposite of the server value — for the agent-tools toggle, a security
// boundary. Each switch must take no second change until its save lands.
for (const [label, body] of [
  ["Resume running sessions after a restart", '{"autoResumeSessions":true}'],
  ["Agent tools (cross-session)", '{"agentToolsEnabled":true}'],
]) {
  test(`${label}: the switch takes no second change until its save lands`, async (t) => {
    const puts = fakeSettings(t, () => Response.json({ autoResumeSessions: false, agentToolsEnabled: false }));
    const { container } = render(createElement(SettingsConfig, settingsProps));
    await settle();
    const toggle = within(container).getByRole("switch", { name: label });
    assert.equal(toggle.disabled, false);

    fireEvent.click(toggle);
    await settle();
    assert.deepEqual(puts.map((p) => p.body), [body]);
    assert.equal(toggle.disabled, true, "an off click now could reach the server before the on");
    fireEvent.click(toggle);
    await settle();
    assert.equal(puts.length, 1);

    puts[0].release();
    await settle();
    assert.equal(toggle.disabled, false);
    assert.equal(toggle.getAttribute("aria-checked"), "true");
  });
}

test("Keyboard shortcuts use + on Windows, list next before previous, and sit above the timing table", async (t) => {
  fakeSettings(t, () => Response.json({}));
  const { container } = render(createElement(SettingsConfig, { ...settingsProps, activeTab: "general" }));
  await settle();
  const section = container.querySelector('[data-search-id="keyboard-shortcuts"]');
  assert.ok(section);
  const text = section.textContent;
  for (const key of ["Ctrl+K", "Ctrl+Alt+N", "Alt+M", "Alt+I", "Alt+Shift+]", "Alt+Shift+[", "Ctrl+Alt+M", "Ctrl+Alt+T", "Shift+Tab"]) {
    assert.ok(text.includes(key), key);
  }
  assert.ok(text.indexOf("Alt+Shift+]") < text.indexOf("Alt+Shift+["), "next tab before previous tab");
  const timings = container.querySelector('[data-search-id="load-timings"]');
  assert.ok(timings);
  assert.ok(section.compareDocumentPosition(timings) & Node.DOCUMENT_POSITION_FOLLOWING, "shortcuts precede load timings");
});
