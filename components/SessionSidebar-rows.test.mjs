import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const { PinnedSessionsGroup } = await import("./SessionSidebar-rows.tsx");
const { translate } = await import("../lib/i18n/index.tsx");
const { formatResetClock } = await import("./ChatInput-banners.tsx");

const noop = () => {};
const session = (id) => ({
  path: `/tmp/${id}.jsonl`,
  id,
  cwd: "/tmp/project",
  name: id,
  created: "2026-01-01T00:00:00.000Z",
  modified: "2026-01-01T00:00:00.000Z",
  messageCount: 1,
  firstMessage: id,
});

const renderPinnedRows = ({ running = [], awaiting = [], unread = [], hostNodes, sessions = [session("done"), session("idle")] }) => renderToStaticMarkup(React.createElement(PinnedSessionsGroup, {
  sessions,
  collapsed: false,
  onToggleCollapsed: noop,
  selectedSessionId: null,
  runningSessionIds: new Set(running),
  awaitingInputIds: new Set(awaiting),
  unreadSessionIds: new Set(unread),
  exitedSessions: new Map(),
  relativeTimeNow: Date.parse("2026-01-02T00:00:00.000Z"),
  onSelectSession: noop,
  pinnedSessionIds: new Set(sessions.map((item) => item.id)),
  onToggleSessionPin: noop,
  parentSessionIds: new Set(),
  hostNodes,
}));

test("a sidebar row shows one clock for the nearer of its scheduled prompt and wake-up", () => {
  const now = Date.parse("2026-01-02T00:00:00.000Z");
  const wakeupDue = now + 10 * 60_000;
  const laterScheduled = now + 20 * 60_000;
  const earlierScheduled = now + 5 * 60_000;
  const wakeupLabel = translate("sessionSidebar.wakesUpAt", { time: formatResetClock(wakeupDue, now) });
  const scheduledLabel = translate("sessionSidebar.scheduledPromptAt", { time: formatResetClock(laterScheduled, now) });
  const earlierLabel = translate("sessionSidebar.scheduledPromptAt", { time: formatResetClock(earlierScheduled, now) });
  const wakeup = { id: "w1", dueAt: wakeupDue, createdAt: now, note: "Check" };

  const onlyWakeup = renderPinnedRows({ sessions: [{ ...session("done"), wakeups: [wakeup] }] });
  assert.ok(onlyWakeup.includes(`title="${wakeupLabel}"`));
  assert.equal(onlyWakeup.split(`title="${wakeupLabel}"`).length - 1, 1, "one clock");

  const wakeupFirst = renderPinnedRows({ sessions: [{ ...session("done"), wakeups: [wakeup], scheduledPrompt: { dueAt: laterScheduled, usageReset: false } }] });
  assert.ok(wakeupFirst.includes(`title="${wakeupLabel}"`));
  assert.equal(wakeupFirst.includes(scheduledLabel), false, "the later scheduled prompt has no second clock");

  const scheduledFirst = renderPinnedRows({ sessions: [{ ...session("done"), wakeups: [wakeup], scheduledPrompt: { dueAt: earlierScheduled, usageReset: false } }] });
  assert.ok(scheduledFirst.includes(`title="${earlierLabel}"`));
  assert.equal(scheduledFirst.includes(wakeupLabel), false, "the later wake-up has no second clock");
});

test("pinned rows show the finished-and-not-opened check like workspace rows", () => {
  const html = renderPinnedRows({ unread: ["done"] });
  assert.equal(html.match(/aria-label="Finished — not opened yet"/g)?.length, 1, "only the unread pin carries the check");
});

test("a pinned session waiting for input shows upstream's waiting mark", () => {
  const html = renderPinnedRows({ running: ["done"], awaiting: ["done"] });
  assert.equal(html.match(/aria-label="Waiting for your input"/g)?.length, 1, "only the waiting pin carries the mark");
});

test("with hosts named, each pinned row says where its session lives and an unreachable host dims its row", () => {
  const html = renderPinnedRows({ hostNodes: new Map([
    ["done", { label: "Build box", statusText: "offline", unavailableReason: "Build box is offline." }],
    ["idle", { label: "This machine", statusText: null, unavailableReason: null }],
  ]) });
  assert.ok(html.includes(">Build box · offline<"), "the offline host is named with its status");
  assert.ok(html.includes(">This machine<"));
  assert.equal(html.match(/On Build box/g)?.length, 2, "screen readers hear the host too (and the label's tooltip names it)");
  const describedBy = html.match(/aria-describedby="([^"]+)"/g) ?? [];
  assert.equal(describedBy.length, 1, "only the unreachable host's row carries a description");
  assert.ok(html.includes(">Build box is offline.<"));
  assert.equal(html.match(/opacity:0.55/g)?.length, 1, "only that row is dimmed");
  assert.ok(!renderPinnedRows({}).includes("This machine"), "a single-host list names no host");
});
