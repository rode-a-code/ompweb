import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test, { afterEach } from "node:test";
import React from "react";
const { act, cleanup, render } = await import("@testing-library/react/pure.js");

const { publishSessionList, resetSessionListStoreForTests } = await import("../lib/session-list-store.ts");
const { useSessionListRow, useWakeupsPaused } = await import("./useSessionList.ts");

afterEach(() => {
  cleanup();
  resetSessionListStoreForTests();
});

const row = (id, extra = {}) => ({
  id, path: `/a/${id}.jsonl`, cwd: "/a", created: "2026-01-01", modified: "2026-01-02", messageCount: 1, firstMessage: id, ...extra,
});
const wakeup = (id, note, dueAt = 10_000) => ({ id, dueAt, createdAt: dueAt - 100, note });

test("a list refresh reaches an open chat whose session prop never changes, including wakeups and the paused flag", async () => {
  let renders = 0;
  function OpenChat({ session }) {
    renders += 1;
    const listed = useSessionListRow(session.id, session.hostId);
    const paused = useWakeupsPaused();
    return React.createElement("div", null, `${listed?.wakeups?.map((item) => item.note).join(",") ?? "none"}${paused ? "|paused" : ""}`);
  }
  const session = { id: "s1", hostId: "local" };
  const view = render(React.createElement(OpenChat, { session }));
  assert.equal(view.container.textContent, "none");
  await act(async () => {
    publishSessionList({ sessions: [row("s1", { wakeups: [wakeup("w1", "Check the deploy")] })], source: "live", wakeupsPaused: true });
  });
  assert.equal(view.container.textContent, "Check the deploy|paused", "the fixed session prop carried no wakeups");

  const before = renders;
  await act(async () => { publishSessionList({ runningSessionIds: ["s1"] }); });
  assert.equal(renders, before, "a running-only publish leaves the same row and paused value");

  await act(async () => {
    publishSessionList({ sessions: [row("s1", { wakeups: [wakeup("w2", "Second check")] })], source: "live", wakeupsPaused: false });
  });
  assert.equal(view.container.textContent, "Second check", "a changed wake-up list reaches the open chat");
});

test("the row is picked by id and host, and a foreign-host row does not match", async () => {
  function Probe() {
    const local = useSessionListRow("s1", "local");
    const remote = useSessionListRow("s1", "box");
    return React.createElement("div", null, `${local?.cwd ?? "none"}|${remote?.cwd ?? "none"}`);
  }
  const view = render(React.createElement(Probe));
  await act(async () => {
    publishSessionList({ sessions: [row("s1", { cwd: "/local", hostId: "local" })], source: "live" });
  });
  assert.equal(view.container.textContent, "/local|none");
  await act(async () => {
    publishSessionList({ sessions: [row("s1", { cwd: "/local", hostId: "local" }), row("s1", { cwd: "/remote", hostId: "box" })], source: "live" });
  });
  assert.equal(view.container.textContent, "/local|/remote");
  await act(async () => {
    publishSessionList({ sessions: [row("s1", { cwd: "/remote2", hostId: "box" })], source: "live" });
  });
  assert.equal(view.container.textContent, "none|/remote2", "a box row with id s1 never stands in for the local one");
});
