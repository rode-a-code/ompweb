import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { createElement, createRef, useState } from "react";
const { cleanup, fireEvent, render, screen, within } = await import("@testing-library/react/pure.js");
globalThis.CSS ??= { escape: (value) => value }; // TabBar's active-tab scroll uses CSS.escape; jsdom has none (as in TabBar.test.mjs)

const { RightPanel } = await import("./RightPanel");
const { translate } = await import("../lib/i18n/index.tsx");

afterEach(cleanup);

function rightPanelProps(overrides) {
  return {
    fileTabs: [],
    activeFileTabId: null,
    rightView: "explorer",
    onSelectView: () => {},
    rightPanelOpen: true,
    onClose: () => {},
    rightPanelWidth: null,
    rightPanelResizing: false,
    rightPanelRef: createRef(),
    activityHostRef: createRef(),
    activityBadge: 0,
    fileExplorerRef: createRef(),
    revealPath: null,
    onRevealDone: () => {},
    explorerCwd: null,
    sourceSessionId: null,
    hostId: "local",
    worktrees: null,
    connectionDiagnosticsOn: false,
    explorerRefreshKey: 0,
    fileSearchOpen: false,
    onToggleFileSearch: () => {},
    onFileSearchOpenChange: () => {},
    explorerUploadBusy: false,
    onUploadBusyChange: () => {},
    explorerGitCount: 0,
    explorerIsRepo: false,
    explorerRefreshing: false,
    isMobile: false,
    isCompactOverlay: false,
    onOpenFile: () => {},
    onSelectFileTab: () => {},
    onCloseFileTab: () => {},
    onCloseOtherFileTabs: () => {},
    onCloseAllFileTabs: () => {},
    onMentionActiveFile: () => {},
    onCopyActiveFilePath: () => {},
    onDownloadActiveFile: () => {},
    onRevealActiveFile: () => {},
    onExplorerRefresh: () => {},
    onExplorerRefreshDone: () => {},
    onAtMention: () => {},
    onAtMentions: () => {},
    onMentionLines: () => {},
    onExplorerGitStatus: () => {},
    onResetRightPanelWidth: () => {},
    onRightPanelResizeStart: () => {},
    onRightPanelResizeKey: () => {},
    ...overrides,
  };
}

/** The real panel with its view controlled by the tab bar, like AppShell. */
function Harness({ isMobile = false, activityBadge = 0, activityHostRef }) {
  const [rightView, onSelectView] = useState("explorer");
  return createElement(RightPanel, rightPanelProps({
    rightView,
    onSelectView,
    isMobile,
    activityBadge,
    ...(activityHostRef ? { activityHostRef } : {}),
  }));
}

test("desktop: Activity is the first tab, shows its badge, and switches to its tabpanel", () => {
  const activityHostRef = createRef();
  render(createElement(Harness, { activityBadge: 2, activityHostRef }));

  const activityLabel = translate("tabBar.activity");
  const tabs = screen.getAllByRole("tab");
  const activity = tabs[0];
  assert.equal(activity.getAttribute("data-tab-id"), "activity");
  assert.equal(activity.getAttribute("aria-label"), activityLabel);
  assert.equal(activity.getAttribute("aria-controls"), "workspace-file-panel-activity");
  assert.equal(within(activity).getByText("2").textContent, "2");

  fireEvent.click(activity);
  assert.equal(activity.getAttribute("aria-selected"), "true");
  const panel = screen.getByRole("tabpanel", { name: activityLabel });
  assert.equal(panel.id, "workspace-file-panel-activity");

  const host = panel.querySelector(".activity-host");
  assert.ok(host);
  assert.equal(activityHostRef.current, host);
  assert.equal(host.childNodes.length, 0, "the host stays empty until the chat portals into it");
  assert.equal(panel.querySelector(".activity-empty").textContent, translate("work.none"));
});

test("desktop: keyboard arrows move between Activity and Explorer in pinned order", async () => {
  render(createElement(Harness));
  const activity = screen.getByRole("tab", { name: translate("tabBar.activity") });
  const explorer = screen.getByRole("tab", { name: "Explorer" });
  activity.focus();
  fireEvent.keyDown(activity, { key: "ArrowRight" });
  await new Promise((resolve) => requestAnimationFrame(resolve));
  assert.equal(document.activeElement, explorer);
  assert.equal(explorer.getAttribute("aria-selected"), "true");
  fireEvent.keyDown(explorer, { key: "ArrowLeft" });
  await new Promise((resolve) => requestAnimationFrame(resolve));
  assert.equal(document.activeElement, activity);
  assert.equal(activity.getAttribute("aria-selected"), "true");
});

test("desktop: no badge is shown while nothing runs", () => {
  render(createElement(Harness, { activityBadge: 0 }));
  const activity = screen.getByRole("tab", { name: translate("tabBar.activity") });
  assert.equal(activity.textContent.includes("0"), false);
});

test("phone: the right panel shows the Activity tab first with its badge and opens its body", () => {
  const activityHostRef = createRef();
  render(createElement(Harness, { isMobile: true, activityBadge: 4, activityHostRef }));
  const tabs = screen.getAllByRole("tab");
  assert.equal(tabs[0].getAttribute("data-tab-id"), "activity", "first in the row, before Notifications");
  assert.equal(tabs[1].getAttribute("data-tab-id"), "notifications");
  const activity = tabs[0];
  assert.equal(activity.getAttribute("aria-label"), translate("tabBar.activity"));
  assert.equal(activity.getAttribute("aria-controls"), "workspace-file-panel-activity");
  assert.equal(within(activity).getByText("4").textContent, "4");

  fireEvent.click(activity);
  assert.equal(activity.getAttribute("aria-selected"), "true");
  const panel = screen.getByRole("tabpanel", { name: translate("tabBar.activity") });
  assert.equal(panel.style.display, "flex");
  assert.equal(activityHostRef.current, panel.querySelector(".activity-host"));
});
