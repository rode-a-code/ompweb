import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import React from "react";
const { cleanup, fireEvent, render, screen, within } = await import("@testing-library/react/pure.js");

const { TabBar } = await import("./TabBar.tsx");
const { translate } = await import("../lib/i18n/index.tsx");

beforeEach(() => {
  globalThis.CSS ??= { escape: (value) => value };
});

afterEach(cleanup);

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

test("right-panel tabs support roving arrows, Home/End, and keyboard close", async () => {
  const selected = [];
  const closed = [];
  const tabs = [
    { id: "alpha", label: "alpha.ts", filePath: "/workspace/alpha.ts" },
    { id: "beta", label: "beta.ts", filePath: "/workspace/beta.ts" },
  ];

  render(React.createElement(TabBar, {
    tabs,
    activeTabId: "alpha",
    onSelectTab: (id) => selected.push(id),
    onCloseTab: (id) => closed.push(id),
    explorerSelected: true,
    onSelectExplorer: () => selected.push("explorer"),
    gitSelected: false,
    onSelectGit: () => selected.push("git"),
    onSelectNotifications: () => selected.push("notifications"),
    worktreesSelected: false,
    onSelectWorktrees: () => selected.push("worktrees"),
  }));

  // Notifications is the first pinned tab, so Home lands there.
  const notifications = screen.getByRole("tab", { name: "Notifications" });

  const explorer = screen.getByRole("tab", { name: "Explorer" });
  const alpha = screen.getByRole("tab", { name: "/workspace/alpha.ts" });
  const beta = screen.getByRole("tab", { name: "/workspace/beta.ts" });
  assert.equal(alpha.tabIndex, 0);
  assert.equal(screen.getByRole("button", { name: "Close alpha.ts" }).tabIndex, 0);

  alpha.focus();
  fireEvent.keyDown(alpha, { key: "ArrowRight" });
  await nextFrame();
  assert.equal(document.activeElement, beta);
  assert.deepEqual(selected, ["beta"]);

  fireEvent.keyDown(beta, { key: "Home" });
  await nextFrame();
  assert.equal(document.activeElement, notifications);
  assert.deepEqual(selected, ["beta", "notifications"]);

  fireEvent.keyDown(notifications, { key: "ArrowRight" });
  await nextFrame();
  assert.equal(document.activeElement, explorer);
  assert.deepEqual(selected, ["beta", "notifications", "explorer"]);

  fireEvent.keyDown(explorer, { key: "End" });
  await nextFrame();
  assert.equal(document.activeElement, beta);
  assert.deepEqual(selected, ["beta", "notifications", "explorer", "beta"]);

  fireEvent.keyDown(beta, { key: "Delete" });
  assert.deepEqual(closed, ["beta"]);

  fireEvent.keyDown(alpha, { key: "ArrowLeft" });
  await nextFrame();
  assert.equal(document.activeElement, screen.getByRole("tab", { name: "Worktrees" }));
  assert.deepEqual(selected, ["beta", "notifications", "explorer", "beta", "worktrees"]);
});

test("Activity is the first pinned tab on desktop, carries its badge, and joins the keyboard order", async () => {
  const selected = [];
  const tabs = [{ id: "alpha", label: "alpha.ts", filePath: "/workspace/alpha.ts" }];
  render(React.createElement(TabBar, {
    tabs,
    activeTabId: "alpha",
    onSelectTab: (id) => selected.push(id),
    onCloseTab: () => {},
    activitySelected: false,
    onSelectActivity: () => selected.push("activity"),
    activityBadge: 3,
    explorerSelected: true,
    onSelectExplorer: () => selected.push("explorer"),
  }));

  const activity = screen.getByRole("tab", { name: translate("tabBar.activity") });
  const explorer = screen.getByRole("tab", { name: "Explorer" });
  const alpha = screen.getByRole("tab", { name: "/workspace/alpha.ts" });
  assert.equal(screen.getAllByRole("tab")[0], activity);
  assert.equal(activity.getAttribute("aria-controls"), "workspace-file-panel-activity");
  assert.equal(within(activity).getByText("3").textContent, "3");

  activity.focus();
  fireEvent.keyDown(activity, { key: "ArrowRight" });
  await nextFrame();
  assert.equal(document.activeElement, explorer);
  assert.deepEqual(selected, ["explorer"]);

  fireEvent.keyDown(explorer, { key: "ArrowLeft" });
  await nextFrame();
  assert.equal(document.activeElement, activity);
  assert.deepEqual(selected, ["explorer", "activity"]);

  fireEvent.keyDown(alpha, { key: "Home" });
  await nextFrame();
  assert.equal(document.activeElement, activity);

  fireEvent.keyDown(activity, { key: "Enter" });
  assert.deepEqual(selected, ["explorer", "activity", "activity", "activity"]);
});

test("on a phone Activity is the first tab before Notifications, carries its badge, and arrows follow the visual order", async () => {
  const selected = [];
  render(React.createElement(TabBar, {
    tabs: [],
    activeTabId: "",
    onSelectTab: () => {},
    onCloseTab: () => {},
    activitySelected: false,
    onSelectActivity: () => selected.push("activity"),
    activityBadge: 2,
    notificationsSelected: false,
    onSelectNotifications: () => selected.push("notifications"),
    explorerSelected: false,
    onSelectExplorer: () => selected.push("explorer"),
  }));
  const tabs = screen.getAllByRole("tab");
  assert.deepEqual(tabs.map((tab) => tab.getAttribute("data-tab-id")), ["activity", "notifications", "explorer"]);
  const activity = tabs[0];
  assert.equal(activity.getAttribute("aria-label"), translate("tabBar.activity"));
  assert.equal(within(activity).getByText("2").textContent, "2");

  activity.focus();
  fireEvent.keyDown(activity, { key: "ArrowRight" });
  await nextFrame();
  assert.equal(document.activeElement, screen.getByRole("tab", { name: "Notifications" }));
  assert.deepEqual(selected, ["notifications"]);
  fireEvent.keyDown(document.activeElement, { key: "ArrowLeft" });
  await nextFrame();
  assert.equal(document.activeElement, activity);
  assert.deepEqual(selected, ["notifications", "activity"]);
  fireEvent.keyDown(document.activeElement, { key: "Home" });
  await nextFrame();
  assert.equal(document.activeElement, activity);
});
