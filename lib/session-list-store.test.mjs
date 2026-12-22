import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test from "node:test";
import React from "react";
import {
  publishSessionList,
  readSessionList,
  resetSessionListStoreForTests,
  subscribeSessionList,
} from "./session-list-store.ts";

const { act, cleanup, render } = await import("@testing-library/react/pure.js");
const { useSessionList } = await import("../hooks/useSessionList.ts");

const row = (id) => ({ id, path: `/a/${id}.jsonl`, cwd: "/a", created: "2026-01-01", modified: "2026-01-02", messageCount: 1, firstMessage: id });

test.beforeEach(() => resetSessionListStoreForTests());
test.afterEach(() => {
  cleanup();
  resetSessionListStoreForTests();
});

test("the store starts empty with no source", () => {
  assert.deepEqual(readSessionList(), { sessions: [], runningSessionIds: [], runningSessions: [], source: "none", fetchedAt: null });
});

test("a cached publish carries the cache's save time and no running state", () => {
  publishSessionList({ sessions: [row("a")], source: "cache", fetchedAt: 42 });
  const snapshot = readSessionList();
  assert.deepEqual(snapshot.sessions.map((session) => session.id), ["a"]);
  assert.equal(snapshot.source, "cache");
  assert.equal(snapshot.fetchedAt, 42);
  assert.deepEqual(snapshot.runningSessionIds, []);
  assert.deepEqual(snapshot.runningSessions, []);
});

test("a live publish stamps the fetch time and replaces the cached rows", () => {
  publishSessionList({ sessions: [row("cached")], source: "cache", fetchedAt: 1 });
  const before = Date.now();
  publishSessionList({ sessions: [row("live")], runningSessionIds: ["live"], runningSessions: [{ id: "live", cwd: "/a", awaitingInput: true }], source: "live" });
  const snapshot = readSessionList();
  assert.deepEqual(snapshot.sessions.map((session) => session.id), ["live"]);
  assert.equal(snapshot.source, "live");
  assert.ok(snapshot.fetchedAt >= before);
  assert.deepEqual(snapshot.runningSessionIds, ["live"]);
  assert.equal(snapshot.runningSessions[0].awaitingInput, true);
});

test("a running frame updates running state and leaves rows and source alone", () => {
  publishSessionList({ sessions: [row("a")], source: "live", fetchedAt: 7 });
  publishSessionList({ runningSessionIds: ["a"], runningSessions: [{ id: "a", cwd: "/a" }] });
  const snapshot = readSessionList();
  assert.deepEqual(snapshot.sessions.map((session) => session.id), ["a"]);
  assert.equal(snapshot.source, "live");
  assert.equal(snapshot.fetchedAt, 7);
  assert.deepEqual(snapshot.runningSessionIds, ["a"]);
});

test("publishing none forgets the fetch time", () => {
  publishSessionList({ sessions: [row("a")], source: "live" });
  publishSessionList({ sessions: [], source: "none" });
  assert.equal(readSessionList().fetchedAt, null);
});

test("subscribers hear every publish until they unsubscribe", () => {
  let calls = 0;
  const unsubscribe = subscribeSessionList(() => { calls += 1; });
  publishSessionList({ sessions: [row("a")], source: "cache" });
  publishSessionList({ runningSessionIds: ["a"] });
  assert.equal(calls, 2);
  unsubscribe();
  publishSessionList({ sessions: [], source: "live" });
  assert.equal(calls, 2);
});

test("each publish yields a new snapshot object, an unchanged read yields the same one", () => {
  publishSessionList({ sessions: [row("a")], source: "live" });
  const first = readSessionList();
  assert.equal(readSessionList(), first);
  publishSessionList({ runningSessionIds: [] });
  assert.notEqual(readSessionList(), first);
});

test("the reset hook returns the store to empty and keeps subscribers", () => {
  let calls = 0;
  const unsubscribe = subscribeSessionList(() => { calls += 1; });
  publishSessionList({ sessions: [row("a")], source: "live" });
  resetSessionListStoreForTests();
  assert.equal(readSessionList().source, "none");
  publishSessionList({ sessions: [row("b")], source: "live" });
  assert.equal(calls, 2);
  unsubscribe();
});

test("useSessionList re-renders on every publish", async () => {
  const seen = [];
  function Probe() {
    const list = useSessionList();
    seen.push(`${list.source}:${list.sessions.map((session) => session.id).join(",")}:${list.runningSessionIds.join(",")}`);
    return null;
  }
  render(React.createElement(Probe));
  await act(async () => { publishSessionList({ sessions: [row("a")], source: "cache", fetchedAt: 1 }); });
  await act(async () => { publishSessionList({ sessions: [row("a"), row("b")], runningSessionIds: ["b"], source: "live" }); });
  await act(async () => { publishSessionList({ runningSessionIds: [] }); });
  assert.deepEqual(seen.filter((entry, index) => entry !== seen[index - 1]), ["none::", "cache:a:", "live:a,b:b", "live:a,b:"]);
});
