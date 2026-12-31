import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Database } from "bun:sqlite";

const dir = mkdtempSync(join(tmpdir(), "omp-wakeups-runner-"));
const previousDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = dir;

const { CLAIM_MS, addWakeup, cancelWakeup, closeWakeupStore, dueWakeups, listPendingWakeups, triggerWakeupNow } = await import("./store.ts");
const { formatWakeupMessage, pokeWakeups, startWakeups, stopWakeups, tickWakeups } = await import("./runner.ts");
const { parseMessageOrigin, splitOriginHeader } = await import("../message-origin.ts");
const { subscribeRunningSessions } = await import("../rpc-manager.ts");
const { closeHostLink } = await import("../hosts/hub.ts");
const { linkHost } = await import("../hosts/link-driver.test-helper.mjs");

const MINUTE = 60_000;
const T0 = new Date(2026, 11, 31, 14, 0, 0).getTime();
const iso = (at) => new Date(at).toISOString();

/** Lets the runner's lazy imports (rpc-manager) and the notify it fires land. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const setAgentToolsOnDisk = (enabled) => writeFileSync(join(dir, "omp-web-settings.json"), JSON.stringify({ agentToolsEnabled: enabled }), "utf8");

/** Collects console.warn lines for the rest of the test. */
function captureWarnings(t) {
  const warned = [];
  const warn = console.warn;
  console.warn = (line) => warned.push(String(line));
  t.after(() => { console.warn = warn; });
  return warned;
}

/** A fresh store and settings, a runner whose clock, host, outbox and timers the test steers. */
function harness(t, { reachable = () => true, outcome = () => "ok", tools = true } = {}) {
  stopWakeups();
  closeWakeupStore();
  rmSync(join(dir, "omp-web"), { recursive: true, force: true });
  setAgentToolsOnDisk(tools);
  const world = { now: T0, timers: [], delivered: [], reached: [], notified: [] };
  startWakeups({
    now: () => world.now,
    schedule: (fn, ms) => {
      const timer = { fn, ms, live: true };
      world.timers.push(timer);
      return () => { timer.live = false; };
    },
    reachable: async (sessionId) => {
      world.reached.push(sessionId);
      return reachable(sessionId);
    },
    deliver: async (sessionId, wakeup, message, origin) => {
      world.delivered.push({ sessionId, wakeup, message, origin });
      return outcome(sessionId, wakeup);
    },
  });
  t.after(stopWakeups);
  t.after(subscribeRunningSessions((update) => world.notified.push(update)));
  return world;
}

const armed = (world) => world.timers.filter((timer) => timer.live).at(-1);
/** Fires the armed timer and waits for the pass it starts. */
const fire = async (world) => {
  const timer = armed(world);
  assert.ok(timer, "a timer is armed");
  timer.fn();
  await tickWakeups();
};
/** The session-move listeners, as rpc-manager calls them once a move is confirmed. */
const move = (from, to) => {
  for (const listener of globalThis.__ompSessionMoveListeners ?? []) listener(from, to);
};
const add = (sessionId, dueAt, extra = {}) =>
  addWakeup({ sessionId, requestId: `${sessionId}-${dueAt}-${extra.requestId ?? "r"}`, dueAt, note: "Check the deploy.", advisor: false, now: T0, ...extra }).wakeup;
const deliveredIds = (world) => world.delivered.map((entry) => entry.wakeup.id).sort();
const pendingIds = (sessionId) => listPendingWakeups(sessionId).map((row) => row.id).sort();
const refreshed = (world) => world.notified.map((update) => update.refreshSessionList);

test.after(() => {
  stopWakeups();
  closeWakeupStore();
  if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousDir;
  rmSync(dir, { recursive: true, force: true });
});

test("a due row goes out on time, once, with omp-web's header, the note and its origin", async (t) => {
  const world = harness(t);
  const wakeup = add("s1", T0 + MINUTE);
  assert.equal(armed(world).ms, 60_000, "armed for the due time (the ceiling)");
  await tickWakeups();
  assert.deepEqual(world.delivered, []);
  world.now = T0 + MINUTE;
  await fire(world);
  assert.equal(world.delivered.length, 1);
  const [{ sessionId, message, origin }] = world.delivered;
  assert.equal(sessionId, "s1");
  assert.equal(message, formatWakeupMessage(wakeup, world.now));
  assert.match(message, /^\[Wake-up you set for yourself on 2026-12-31 at 14:00, due 2026-12-31T14:01:00[+-]\d{2}:\d{2}\. Sent by omp-web, not typed by the user\.\]\n\nCheck the deploy\.$/);
  assert.deepEqual(splitOriginHeader(message), { header: message.split("\n\n")[0], body: "Check the deploy." });
  assert.deepEqual(parseMessageOrigin(JSON.parse(JSON.stringify(origin))), {
    v: 1,
    kind: "wakeup",
    sentAt: iso(T0 + MINUTE),
    wakeup: { id: wakeup.id, dueAt: iso(T0 + MINUTE), setAt: iso(T0) },
  });
  assert.deepEqual(listPendingWakeups("s1"), []);
  world.now += 5 * MINUTE;
  await tickWakeups();
  assert.equal(world.delivered.length, 1, "sent once");
  assert.equal(armed(world).ms, 60_000, "nothing left: the ceiling covers the other server and the clock");
});

test("late after downtime the note says so, but not within five minutes", async (t) => {
  const world = harness(t);
  const late = add("s1", T0 + MINUTE, { requestId: "late" });
  const onTime = add("s2", T0 + 4 * MINUTE, { requestId: "on-time" });
  world.now = T0 + 4 * MINUTE + 5 * MINUTE - 1;
  await tickWakeups();
  assert.deepEqual(deliveredIds(world), [late.id, onTime.id].sort());
  const text = Object.fromEntries(world.delivered.map((entry) => [entry.wakeup.id, entry.message]));
  const lateClock = formatWakeupMessage(late, world.now).match(/it is now ([^.]*)\./)[1];
  assert.match(text[late.id], new RegExp(`due [^ ]+\\. Sent by omp-web, not typed by the user\\. omp-web could not send it on time; it is now ${lateClock.replace(/[+]/g, "\\+")}\\.]\\n\\nCheck the deploy\\.$`));
  assert.deepEqual(splitOriginHeader(text[late.id])?.body, "Check the deploy.", "a late note splits like any other");
  assert.doesNotMatch(text[onTime.id], /could not send/);
});

test("an early wake-up says who triggered it, in the note and in the origin", async (t) => {
  const world = harness(t);
  const wakeup = add("s1", T0 + 30 * MINUTE);
  await tickWakeups();
  assert.deepEqual(world.delivered, []);
  await settle();
  assert.equal(triggerWakeupNow("s1", wakeup.id, world.now), "triggered");
  await settle();
  assert.equal(armed(world).ms, 0, "the store's change arms a tick at once");
  await fire(world);
  assert.equal(world.delivered.length, 1);
  assert.match(world.delivered[0].message, /Sent by omp-web, not typed by the user\. The user triggered it early, at .+\.\]\n\nCheck the deploy\.$/);
  assert.deepEqual(parseMessageOrigin(JSON.parse(JSON.stringify(world.delivered[0].origin))).wakeup, { id: wakeup.id, dueAt: iso(T0 + 30 * MINUTE), setAt: iso(T0), early: true });
  await settle();
  assert.deepEqual(refreshed(world), [true, true, true], "this server's pages hear of its own changes: the add, the trigger, the sending");
});

test("host offline: the row stays pending and cancellable, and goes out once the host is back", async (t) => {
  let online = false;
  const world = harness(t, { reachable: () => online });
  const waiting = add("s1", T0 + MINUTE, { requestId: "waiting" });
  world.now = T0 + MINUTE;
  await tickWakeups();
  assert.deepEqual(world.delivered, []);
  assert.deepEqual(pendingIds("s1"), [waiting.id]);
  assert.equal(armed(world).ms, 30_000, "a row still due waits 30 s, not a busy loop");
  world.now += 30_000;
  await fire(world);
  assert.deepEqual(world.reached, ["s1", "s1"]);
  assert.deepEqual(world.delivered, []);
  const cancelled = add("s1", T0 + 2 * MINUTE, { requestId: "cancelled" });
  world.now = T0 + 2 * MINUTE;
  await tickWakeups();
  assert.equal(cancelWakeup("s1", cancelled.id, world.now), "cancelled", "an offline row holds no claim");
  assert.equal(cancelWakeup("s1", waiting.id, world.now), "cancelled");
  assert.deepEqual(world.delivered, []);
  online = true;
  const ready = add("s1", T0 + 3 * MINUTE, { requestId: "ready" });
  world.now = T0 + 3 * MINUTE;
  await fire(world);
  assert.deepEqual(deliveredIds(world), [ready.id]);
});

test("a session no host has any more loses its wake-ups without a word", async (t) => {
  const warned = captureWarnings(t);
  const world = harness(t, { reachable: (sessionId) => sessionId === "s1" ? "gone" : false });
  add("s1", T0 + MINUTE, { requestId: "gone" });
  add("s1", T0 + 20 * MINUTE, { requestId: "later" });
  add("s2", T0 + MINUTE, { requestId: "other" });
  world.now = T0 + MINUTE;
  await tickWakeups();
  assert.deepEqual(world.delivered, [], "nothing to deliver to");
  assert.deepEqual(listPendingWakeups("s1"), []);
  assert.deepEqual(listPendingWakeups("s2").map((row) => row.requestId), ["other"], "only the gone session's rows go");
  assert.equal(warned.length, 0);
});

test("the outbox's answers: retry keeps the row, gone removes the session, a refusal is logged once and ends the row", async (t) => {
  const warned = captureWarnings(t);
  const world = harness(t, {
    outcome: (sessionId) => ({ retry: "retry", gone: "gone", refused: { rejected: "400 invalid_outbox_entry" } })[sessionId],
  });
  const retry = add("retry", T0 + MINUTE);
  const gone = add("gone", T0 + MINUTE);
  const refused = add("refused", T0 + MINUTE);
  world.now = T0 + MINUTE;
  await tickWakeups();
  assert.deepEqual(deliveredIds(world), [retry.id, gone.id, refused.id].sort());
  assert.deepEqual(pendingIds("retry"), [retry.id]);
  assert.equal(cancelWakeup("retry", retry.id, world.now), "cancelled", "a retry holds no claim");
  assert.deepEqual(listPendingWakeups("gone"), []);
  assert.deepEqual(listPendingWakeups("refused"), []);
  assert.deepEqual(dueWakeups(world.now + 10 * MINUTE).map((row) => row.id), [], "a refused row is not asked again");
  assert.equal(warned.length, 1);
  assert.match(warned[0], /^\[omp-web\] wake-ups: the outbox of refused refused wake-up .* \(400 invalid_outbox_entry\); it will not be sent$/);
});

test("a row another server is sending is left alone until that claim is old", async (t) => {
  const world = harness(t);
  const wakeup = add("s1", T0 + MINUTE);
  world.now = T0 + MINUTE;
  const other = new Database(join(dir, "omp-web", "wakeups.sqlite"));
  t.after(() => other.close(true));
  assert.equal(other.prepare("UPDATE wakeups SET claimed_at = ? WHERE id = ?").run(world.now, wakeup.id).changes, 1);
  await tickWakeups();
  assert.deepEqual(world.reached, []);
  assert.deepEqual(world.delivered, []);
  assert.deepEqual(pendingIds("s1"), [wakeup.id]);
  assert.equal(cancelWakeup("s1", wakeup.id, world.now), "sending");
  world.now += CLAIM_MS;
  await tickWakeups();
  assert.deepEqual(world.delivered, [], "the claim is live up to CLAIM_MS");
  world.now += 1;
  await tickWakeups();
  assert.deepEqual(deliveredIds(world), [wakeup.id], "then this server takes the row over");
});

test("two servers, one store: what the other adds is sent here and told to this server's pages", async (t) => {
  let outboxAnswer = "retry";
  const world = harness(t, { outcome: (sessionId) => sessionId === "s2" ? outboxAnswer : "ok" });
  const own = add("s1", T0 + MINUTE, { requestId: "own" });
  await settle();
  assert.deepEqual(refreshed(world), [true], "this server's own add pokes");
  world.now = T0 + MINUTE;
  await tickWakeups();
  assert.deepEqual(deliveredIds(world), [own.id]);
  await settle();
  assert.equal(world.notified.length, 2, "the add and the sending");
  await tickWakeups();
  await settle();
  assert.equal(world.notified.length, 2, "nothing changed elsewhere: the pass alone is no news");
  const other = new Database(join(dir, "omp-web", "wakeups.sqlite"));
  t.after(() => other.close(true));
  other.prepare("INSERT INTO wakeups (id, session_id, request_id, due_at, created_at, note, early) VALUES (?, ?, ?, ?, ?, ?, 1)").run("from-other", "s2", null, world.now + MINUTE, T0, "Set by the other server.");
  assert.equal(armed(world).ms, 60_000, "this server did not see the write: the ceiling covers it");
  await fire(world);
  assert.deepEqual(world.delivered.slice(1).map((entry) => entry.wakeup.id), ["from-other"], "the other server's row goes out from here");
  await settle();
  assert.equal(world.notified.length, 3, "the pass saw the other server's write: the pages refresh (the retry changed nothing)");
  outboxAnswer = "ok";
  await tickWakeups();
  await settle();
  assert.equal(world.notified.length, 4, "and once it is sent");
  assert.equal(world.delivered[1].message.endsWith("Set by the other server."), true);
  assert.deepEqual(listPendingWakeups("s2"), []);
});

test("with Agent tools off nothing is sent; the rows stay and can be cancelled, and go out once it is back on", async (t) => {
  const world = harness(t, { tools: false });
  const kept = add("s1", T0 + MINUTE, { requestId: "kept" });
  const cancelled = add("s1", T0 + MINUTE, { requestId: "cancelled" });
  world.now = T0 + MINUTE;
  await tickWakeups();
  assert.deepEqual(world.reached, []);
  assert.deepEqual(world.delivered, []);
  assert.deepEqual(listPendingWakeups("s1").map((row) => row.requestId).sort(), ["cancelled", "kept"]);
  assert.equal(armed(world).ms, 30_000, "the due rows wait the retry bound: no pass after pass while nothing may be sent");
  assert.equal(cancelWakeup("s1", cancelled.id, world.now), "cancelled");
  setAgentToolsOnDisk(true);
  await tickWakeups();
  assert.deepEqual(deliveredIds(world), [kept.id]);
});

test("Agent tools switched off while a pass runs: the rows it did not reach wait the retry bound like the ones it tried", async (t) => {
  let switched = false;
  const world = harness(t, {
    reachable: (sessionId) => {
      if (sessionId === "s1" && !switched) {
        switched = true;
        setAgentToolsOnDisk(false);
      }
      return true;
    },
  });
  const first = add("s1", T0 + MINUTE, { requestId: "first" });
  const unreached = add("s2", T0 + MINUTE + 1, { requestId: "unreached" });
  world.now = T0 + MINUTE + 1;
  await tickWakeups();
  assert.deepEqual(world.reached, ["s1"], "the pass stopped before the second row");
  assert.deepEqual(world.delivered, [], "the row whose host was asked saw the setting too and was kept");
  assert.deepEqual(pendingIds("s1"), [first.id]);
  assert.deepEqual(pendingIds("s2"), [unreached.id]);
  assert.equal(armed(world).ms, 30_000, "the unreached row is not sent at once, pass after pass: the retry bound");
  setAgentToolsOnDisk(true);
  await fire(world);
  assert.deepEqual(deliveredIds(world), [first.id, unreached.id].sort());
});

test("a store that can be read but not written (a full disk) is tried again after the retry bound, with one warning per try", async (t) => {
  const warned = captureWarnings(t);
  const world = harness(t);
  const stuck = add("s1", T0 + MINUTE, { requestId: "stuck" });
  world.now = T0 + MINUTE;
  globalThis.__ompWakeupStore.db.prepare("PRAGMA query_only = ON").run();
  t.after(() => globalThis.__ompWakeupStore?.db.prepare("PRAGMA query_only = OFF").run());
  const failed = () => warned.filter((line) => line.startsWith("[omp-web] wake-ups: tick failed")).length;
  await tickWakeups();
  assert.deepEqual(world.reached, [], "nothing was claimed: the pass could not write");
  assert.equal(failed(), 1);
  assert.equal(armed(world).ms, 30_000, "not a pass after pass over the same row");
  world.now += 30_000;
  await fire(world);
  assert.equal(failed(), 2, "one warning per try");
  assert.equal(armed(world).ms, 30_000);
  assert.deepEqual(pendingIds("s1"), [stuck.id], "the row is still there, to go out once the store can be written");
});

test("a store that cannot be opened at startup does not leave wake-ups without a timer: every tick tries the store again", async (t) => {
  const warned = captureWarnings(t);
  stopWakeups();
  closeWakeupStore();
  rmSync(join(dir, "omp-web"), { recursive: true, force: true });
  setAgentToolsOnDisk(true);
  // A directory where the store should be: no server can open it.
  mkdirSync(join(dir, "omp-web", "wakeups.sqlite"), { recursive: true });
  const world = { now: T0, timers: [], delivered: [] };
  startWakeups({
    now: () => world.now,
    schedule: (fn, ms) => {
      const timer = { fn, ms, live: true };
      world.timers.push(timer);
      return () => { timer.live = false; };
    },
    reachable: async () => true,
    deliver: async (_sessionId, wakeup) => {
      world.delivered.push(wakeup.id);
      return "ok";
    },
  });
  t.after(stopWakeups);
  const bounded = () => armed(world)?.ms > 0 && armed(world).ms <= 60_000;
  assert.ok(bounded(), "a timer within the ceiling is armed although the store could not be read");
  assert.equal(warned.filter((line) => line.includes("wake-ups: the due wake-ups could not be read")).length, 1, "said once");
  await tickWakeups();
  assert.ok(bounded(), "the tick fails the same way and arms the next one");
  assert.deepEqual(world.delivered, []);
  // The obstacle goes away: the next tick is an ordinary one.
  rmSync(join(dir, "omp-web", "wakeups.sqlite"), { recursive: true, force: true });
  const wakeup = add("s1", T0 + MINUTE);
  await settle();
  assert.equal(armed(world).ms, 60_000, "the add pokes: the timer follows the due time");
  world.now = T0 + MINUTE;
  await fire(world);
  assert.deepEqual(world.delivered, [wakeup.id]);
});

test("the real outbox throwing after it committed the entry keeps the claim: a cancel says sending, and nothing asks the outbox again until the claim expires", async (t) => {
  const warned = captureWarnings(t);
  const world = harness(t);
  stopWakeups();
  startWakeups({ now: () => world.now, schedule: () => () => {}, reachable: async () => true }); // the real deliver
  const outbox = await import("../message-outbox.ts");
  t.after(() => outbox.closeOutboxStore());
  // A wake-up set under a session's old id (omp moved the session since): the outbox files the entry under that id
  // and rewrites it to the current one after the commit. A trigger makes that write fail, as a full disk would.
  const wakeup = add("moved", T0 + MINUTE);
  await settle();
  world.now = T0 + MINUTE;
  const live = { sessionId: "s1", host: { id: "wakeups-test-host", label: "Wake-ups test host", status: () => "online" }, isAlive: () => true, isRunning: () => false };
  const registry = (globalThis.__ompSessions ??= new Map());
  registry.set("s1", live);
  registry.set("moved", live);
  outbox.outboxEntries("s1");
  globalThis.__ompOutboxStore.db.exec("CREATE TRIGGER wakeups_test_disk_full BEFORE UPDATE OF session_id ON entries BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
  try {
    await tickWakeups();
  } finally {
    registry.delete("s1");
    registry.delete("moved");
  }
  assert.equal(warned.filter((line) => line.startsWith(`[omp-web] wake-ups: wake-up ${wakeup.id} of moved was not sent: `)).length, 1);
  assert.deepEqual(outbox.outboxEntries("moved").map((entry) => entry.id), [`wake-${wakeup.id}`], "the outbox holds the entry although it did not answer");
  assert.equal(cancelWakeup("moved", wakeup.id, world.now), "sending", "the claim is kept: the entry may still go out");
  assert.deepEqual(dueWakeups(world.now), [], "nothing asks the outbox again meanwhile");
  assert.equal(cancelWakeup("moved", wakeup.id, world.now + CLAIM_MS + 1), "cancelled", "the claim expires by itself");
});

/** Runs `after` each time the store's due list is read, after the rows were read and before the caller goes on. */
function onDueListRead(after) {
  const db = globalThis.__ompWakeupStore.db;
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const statement = prepare(sql);
    if (!sql.includes("(early = 1 OR due_at <= ?)")) return statement;
    const all = statement.all.bind(statement);
    statement.all = (...args) => {
      const rows = all(...args);
      after();
      return rows;
    };
    return statement;
  };
}

test("the due read and the timer share one clock reading: a row that becomes due in between is still waited for to the millisecond", async (t) => {
  const world = harness(t);
  stopWakeups();
  const dueAt = T0 + MINUTE + 1;
  const wakeup = add("s1", dueAt);
  let now = dueAt - 1;
  // The clock moves on right after the due list was read for the timer, as a millisecond that passes would: the row is
  // in neither list then (not due, not future) unless both read the same moment.
  let dueReads = 0;
  let flipAt = 1;
  onDueListRead(() => {
    if (++dueReads === flipAt) now = dueAt;
  });
  startWakeups({
    now: () => now,
    schedule: (fn, ms) => { world.timers.push({ fn, ms, live: true }); return () => {}; },
    reachable: async () => true,
    deliver: async (_sessionId, wakeup) => {
      world.delivered.push({ wakeup });
      return "ok";
    },
  });
  assert.equal(armed(world).ms, 1, "at startup");
  now = dueAt - 1;
  dueReads = 0;
  pokeWakeups();
  assert.equal(armed(world).ms, 1, "after a change");
  now = dueAt - 1;
  dueReads = 0;
  flipAt = 2; // a pass reads the due list itself, then the timer's read follows
  await tickWakeups();
  assert.deepEqual(world.delivered, [], "the pass saw nothing due");
  assert.equal(armed(world).ms, 1, "after a pass: not the 60 s ceiling");
  await fire(world);
  assert.deepEqual(deliveredIds(world), [wakeup.id], "and it goes out at its due time");
});

test("a cancelled wake-up is not sent, even when the cancel lands just before the tick", async (t) => {
  const world = harness(t);
  const wakeup = add("s1", T0 + MINUTE);
  world.now = T0 + MINUTE;
  assert.equal(cancelWakeup("s1", wakeup.id, world.now), "cancelled");
  await tickWakeups();
  assert.deepEqual(world.reached, []);
  assert.deepEqual(world.delivered, []);
});

test("a confirmed session move carries the wake-ups along", async (t) => {
  const world = harness(t);
  const wakeup = add("old", T0 + MINUTE);
  await settle();
  move("old", "new");
  assert.deepEqual(listPendingWakeups("old"), []);
  assert.deepEqual(pendingIds("new"), [wakeup.id]);
  await settle();
  assert.deepEqual(refreshed(world), [true, true], "the move is a change the pages must see");
  world.now = T0 + MINUTE;
  await fire(world);
  assert.deepEqual(world.delivered.map((entry) => [entry.sessionId, entry.wakeup.id]), [["new", wakeup.id]]);
});

test("a poke after a change arms a tick at once", async (t) => {
  const world = harness(t);
  const wakeup = add("s1", T0 + MINUTE, { requestId: "pending" });
  assert.equal(armed(world).ms, 60_000);
  world.now = T0 + 30 * 1000;
  pokeWakeups();
  await settle();
  assert.equal(armed(world).ms, 30_000, "nothing due yet: the tick waits for the due time, not a busy loop");
  assert.deepEqual(refreshed(world), [true, true]);
  world.now = T0 + MINUTE;
  await fire(world);
  assert.deepEqual(deliveredIds(world), [wakeup.id]);
});

test("stopped: no timer, no send, no listener; started again it picks up where the store is", async (t) => {
  const world = harness(t);
  const wakeup = add("s1", T0 + MINUTE);
  world.now = T0 + MINUTE;
  stopWakeups();
  assert.equal(armed(world), undefined);
  await tickWakeups();
  assert.deepEqual(world.delivered, []);
  assert.deepEqual(pendingIds("s1"), [wakeup.id], "the store outlives the runner");
  move("s1", "s9");
  assert.deepEqual(pendingIds("s1"), [wakeup.id], "its move listener is gone too");
  const later = [];
  startWakeups({ now: () => world.now, schedule: () => () => {}, reachable: async () => true, deliver: async (sessionId, row) => { later.push({ sessionId, row }); return "ok"; } });
  await tickWakeups();
  assert.deepEqual(later.map((entry) => [entry.sessionId, entry.row.id]), [["s1", wakeup.id]]);
});

test("a cancel while the host is asked is refused as sending, unless the claim has expired meanwhile: then the row is not sent", async (t) => {
  let answer;
  const asked = new Promise((resolve) => { answer = resolve; });
  const world = harness(t, { reachable: async () => { await asked; return true; } });
  const quick = add("s1", T0 + MINUTE, { requestId: "quick" });
  world.now = T0 + MINUTE;
  const pass = tickWakeups();
  await settle();
  assert.deepEqual(world.reached, ["s1"], "claimed, now asking the host");
  assert.equal(cancelWakeup("s1", quick.id, world.now), "sending", "a live claim: the user is told it is being sent");
  // The ask outlives the claim (a machine that slept) and the user cancels the claimed row meanwhile: the renewal
  // right before the send sees that the row is gone.
  world.now += CLAIM_MS + 1;
  assert.equal(cancelWakeup("s1", quick.id, world.now), "cancelled", "the claim expired: the cancel is honoured");
  answer();
  await pass;
  assert.deepEqual(world.delivered, [], "so the row is not sent, although its host said yes");
  assert.deepEqual(listPendingWakeups("s1"), []);
});

test("the claim is renewed right before the send: a cancel that comes once the host has answered is refused, although the first claim has run out", async (t) => {
  let answer;
  const asked = new Promise((resolve) => { answer = resolve; });
  let finish;
  const sending = new Promise((resolve) => { finish = resolve; });
  let started;
  const inSend = new Promise((resolve) => { started = resolve; });
  const world = harness(t, {
    reachable: async () => {
      await asked;
      return true;
    },
    outcome: async () => {
      started();
      await sending;
      return "ok";
    },
  });
  const quick = add("s1", T0 + MINUTE, { requestId: "quick" });
  world.now = T0 + MINUTE;
  const pass = tickWakeups();
  await settle();
  assert.deepEqual(world.reached, ["s1"], "claimed at the due time, now asking the host");
  // The host takes longer than a claim lasts: by the time it answers, the claim made at the due time has run out.
  world.now += CLAIM_MS + 1;
  answer();
  await inSend;
  assert.equal(cancelWakeup("s1", quick.id, world.now), "sending", "the claim was renewed right before the send");
  assert.equal(cancelWakeup("s1", quick.id, world.now + CLAIM_MS), "sending");
  finish();
  await pass;
  assert.deepEqual(deliveredIds(world), [quick.id], "it went out: the cancel was rightly refused");
  assert.deepEqual(listPendingWakeups("s1"), []);
});

test("a cancel during the send is refused as sending; a throw from the outbox keeps the claim until it expires", async (t) => {
  const warned = captureWarnings(t);
  let finish;
  const sending = new Promise((resolve) => { finish = resolve; });
  let throwing = false;
  const world = harness(t, {
    outcome: async () => {
      if (throwing) throw new Error("socket hang up");
      await sending;
      return "ok";
    },
  });
  const wakeup = add("s1", T0 + MINUTE);
  world.now = T0 + MINUTE;
  const pass = tickWakeups();
  await settle();
  assert.equal(world.delivered.length, 1, "the send is under way");
  assert.equal(cancelWakeup("s1", wakeup.id, world.now), "sending", "the claim was renewed right before the send");
  assert.equal(cancelWakeup("s1", wakeup.id, world.now + CLAIM_MS), "sending");
  finish();
  await pass;
  assert.deepEqual(listPendingWakeups("s1"), [], "sent");
  throwing = true;
  const lost = add("s1", T0 + 2 * MINUTE, { requestId: "lost" });
  world.now = T0 + 2 * MINUTE;
  await tickWakeups();
  assert.equal(warned.filter((line) => line.includes(`wake-up ${lost.id} of s1 was not sent`)).length, 1);
  assert.equal(cancelWakeup("s1", lost.id, world.now), "sending", "the outbox may hold the entry: the claim is kept");
  assert.deepEqual(dueWakeups(world.now), [], "and nothing asks the outbox again meanwhile");
  assert.equal(cancelWakeup("s1", lost.id, world.now + CLAIM_MS + 1), "cancelled", "once the claim has expired");
});

test("one waiting row does not delay another: the timer follows the next due time, within the retry bound", async (t) => {
  let online = false;
  const world = harness(t, { reachable: (sessionId) => sessionId === "waiting" ? online : true });
  add("waiting", T0 + MINUTE, { requestId: "waiting" });
  world.now = T0 + MINUTE;
  await tickWakeups();
  assert.equal(armed(world).ms, 30_000, "only the waiting row: the retry bound");
  const soon = add("soon", T0 + MINUTE + 5_000, { requestId: "soon" });
  await settle();
  assert.equal(armed(world).ms, 5_000, "the next due time wins over the retry bound");
  world.now = T0 + MINUTE + 5_000;
  await fire(world);
  assert.deepEqual(deliveredIds(world), [soon.id]);
  await settle();
  assert.equal(armed(world).ms, 30_000, "and the waiting row is tried again 30 s later");
});

test("a Wake now pressed while a pass runs goes out with the pass that follows, at once", async (t) => {
  let answer;
  const asked = new Promise((resolve) => { answer = resolve; });
  let first = true;
  const world = harness(t, {
    reachable: async () => {
      if (first) {
        first = false;
        await asked;
      }
      return true;
    },
  });
  const slow = add("s1", T0 + MINUTE, { requestId: "slow" });
  const later = add("s2", T0 + 30 * MINUTE, { requestId: "later" });
  world.now = T0 + MINUTE;
  const pass = tickWakeups();
  await settle();
  assert.equal(triggerWakeupNow("s2", later.id, world.now), "triggered");
  await settle();
  answer();
  await pass;
  assert.deepEqual(deliveredIds(world), [slow.id]);
  await settle();
  assert.equal(armed(world).ms, 0, "that pass never saw the early row: the next one runs at once");
  await fire(world);
  assert.deepEqual(deliveredIds(world), [later.id, slow.id].sort());
});

test("a host back online starts a pass: the hub's hello reaches the runner and the waiting row itself goes out", async (t) => {
  let online = false;
  const world = harness(t, { reachable: () => online });
  const waiting = add("s1", T0 + MINUTE, { requestId: "waiting" });
  world.now = T0 + MINUTE;
  await tickWakeups();
  assert.deepEqual(deliveredIds(world), []);
  assert.deepEqual(pendingIds("s1"), [waiting.id]);
  online = true;
  const remote = await linkHost("Remote");
  t.after(() => closeHostLink(remote.id));
  await settle();
  assert.deepEqual(world.reached, ["s1", "s1"], "the hello ran a pass without a timer");
  assert.deepEqual(deliveredIds(world), [waiting.id]);
});

/** A second omp-web server in its own process, on the same store file: `code` runs with the runner and the store in scope. */
const childServer = (code) => {
  const run = spawnSync(process.execPath, ["-e", `
    const { startWakeups, stopWakeups, tickWakeups } = await import(${JSON.stringify(new URL("./runner.ts", import.meta.url).href)});
    const { claimWakeup, listPendingWakeups } = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
    ${code}
  `], { env: { ...process.env, PI_CODING_AGENT_DIR: dir }, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim().split("\n").at(-1);
};

test("two servers, one store: a claim left by a server that crashed is taken over once it expires, and two runners each send their own rows", async (t) => {
  const world = harness(t);
  const crashed = add("s1", T0 + MINUTE, { requestId: "crashed" });
  world.now = T0 + MINUTE;
  // Server B claims the row and dies before sending: no release, no close.
  const claim = JSON.parse(childServer(`console.log(JSON.stringify(claimWakeup(${JSON.stringify(crashed.id)}, ${world.now})));`));
  assert.ok(claim.id);
  await tickWakeups();
  assert.deepEqual(world.delivered, [], "B's live claim is respected");
  assert.equal(cancelWakeup("s1", crashed.id, world.now), "sending");
  world.now += CLAIM_MS + 1;
  await tickWakeups();
  assert.deepEqual(deliveredIds(world), [crashed.id], "B is gone: A takes the row over");

  // Both due, both alive: each sends what it claimed and leaves the other's claim alone.
  stopWakeups();
  let answer;
  const asked = new Promise((resolve) => { answer = resolve; });
  world.reached = [];
  world.delivered = [];
  startWakeups({
    now: () => world.now,
    schedule: () => () => {},
    reachable: async (sessionId) => {
      world.reached.push(sessionId);
      if (sessionId === "mine") await asked;
      return true;
    },
    deliver: async (sessionId, wakeup) => {
      world.delivered.push({ sessionId, wakeup });
      return "ok";
    },
  });
  const mine = add("mine", T0 + 2 * MINUTE, { requestId: "mine" });
  const theirs = add("theirs", T0 + 2 * MINUTE + 1, { requestId: "theirs" });
  world.now = T0 + 2 * MINUTE;
  const pass = tickWakeups();
  await settle();
  assert.deepEqual(world.reached, ["mine"], "A claimed its row and is asking the host");
  const other = JSON.parse(childServer(`
    const sent = [];
    startWakeups({ now: () => ${world.now + 1}, schedule: () => () => {}, reachable: async () => true, deliver: async (_sessionId, wakeup) => { sent.push(wakeup.id); return "ok"; } });
    await tickWakeups();
    stopWakeups();
    console.log(JSON.stringify({ sent, pending: listPendingWakeups().map((wakeup) => wakeup.id) }));
  `));
  assert.deepEqual(other, { sent: [theirs.id], pending: [mine.id] }, "B sent the free row and left A's claimed row alone");
  answer();
  await pass;
  assert.deepEqual(deliveredIds(world), [mine.id]);
  assert.deepEqual(listPendingWakeups(), []);
});
