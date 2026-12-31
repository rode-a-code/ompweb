import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Database } from "bun:sqlite";

const store = await import("./store.ts");

const T0 = 1_790_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * 60 * MINUTE;

/** A fresh agent dir; `reopen()` drops the cached handle, as a restart would. */
function isolated(t) {
  const dir = mkdtempSync(join(tmpdir(), "omp-wakeup-store-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const connections = new Set();
  store.closeWakeupStore();
  t.after(() => {
    if (connections.has(globalThis.__ompWakeupStore?.db)) globalThis.__ompWakeupStore = undefined;
    store.closeWakeupStore();
    for (const connection of connections) connection.close(true);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    path: join(dir, "omp-web", "wakeups.sqlite"),
    reopen: store.closeWakeupStore,
    /** A second connection to the same file: what another omp-web server looks like to this one. */
    other: () => {
      const connection = new Database(join(dir, "omp-web", "wakeups.sqlite"));
      connections.add(connection);
      return connection;
    },
    /** Another server for real: a second process opens the same file and claims with the store's own code. */
    otherServerClaims: (id, at) => {
      const run = spawnSync(process.execPath, ["-e", `
        const { claimWakeup } = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
        console.log(JSON.stringify(claimWakeup(${JSON.stringify(id)}, ${at}) ? "claimed" : null));
      `], { env: { ...process.env, PI_CODING_AGENT_DIR: dir }, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      return JSON.parse(run.stdout.trim());
    },
  };
}

const add = (sessionId, dueAt, extra = {}) => store.addWakeup({ sessionId, requestId: `${sessionId}-${dueAt}-${extra.requestId ?? "r"}`, dueAt, note: `note ${dueAt}`, advisor: false, now: T0, ...extra }).wakeup;

test("reading never creates the store; the first wake-up does, owner-only", (t) => {
  const { path } = isolated(t);
  store.listPendingWakeups();
  store.listSessionWakeups("s1");
  store.pendingWakeupsBySession(["s1"]);
  assert.equal(store.nextFutureDueAt(T0), null);
  assert.deepEqual(store.dueWakeups(T0), []);
  assert.equal(store.findWakeupByRequest("s1", "r1"), undefined);
  store.sweepWakeups(T0);
  store.removeSessionWakeups("s1");
  store.renameSessionWakeups("s1", "s2");
  assert.equal(store.cancelWakeup("s1", "x", T0), "not_found");
  assert.equal(store.triggerWakeupNow("s1", "x", T0), "not_found");
  assert.equal(store.storeVersion(), undefined);
  assert.equal(existsSync(path), false, "a list, delete or move must not create the store");
  add("s1", T0 + MINUTE);
  assert.equal(existsSync(path), true);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("a due row is claimed once; a second connection cannot take a live claim, and takes it once it expires", (t) => {
  const { otherServerClaims } = isolated(t);
  const wakeup = add("s1", T0 + MINUTE);
  assert.deepEqual(store.dueWakeups(T0 + MINUTE).map((row) => row.id), [wakeup.id]);
  assert.ok(store.claimWakeup(wakeup.id, T0 + MINUTE));
  assert.equal(store.claimWakeup(wakeup.id, T0 + MINUTE + 1), null, "the same server does not claim twice");
  assert.deepEqual(store.dueWakeups(T0 + MINUTE + 1), [], "a claimed row is not due again");
  const free = T0 + MINUTE + store.CLAIM_MS + 1;
  assert.equal(otherServerClaims(wakeup.id, free - 1), null, "another server's claim is live for CLAIM_MS");
  assert.deepEqual(store.dueWakeups(free - 1), []);
  assert.equal(otherServerClaims(wakeup.id, free), "claimed", "an expired claim is taken over");
  assert.deepEqual(store.dueWakeups(free + store.CLAIM_MS), [], "and the new claim is live in turn");
  assert.deepEqual(store.dueWakeups(free + store.CLAIM_MS + 1).map((row) => row.id), [wakeup.id]);
  assert.equal(store.markWakeupSent(wakeup.id, T0), true);
  assert.equal(store.markWakeupSent(wakeup.id, T0), false, "sent once");
});

test("cancel and now report sending against a live claim and act once it is old or released", (t) => {
  isolated(t);
  const first = add("s1", T0 + 10 * MINUTE, { requestId: "a" });
  const second = add("s1", T0 + 20 * MINUTE, { requestId: "b" });
  const firstClaim = store.claimWakeup(first.id, T0);
  assert.ok(firstClaim);
  assert.equal(store.cancelWakeup("s1", first.id, T0 + MINUTE), "sending");
  assert.equal(store.triggerWakeupNow("s1", first.id, T0 + MINUTE), "sending");
  store.releaseWakeup(first.id, firstClaim);
  assert.equal(store.cancelWakeup("s1", first.id, T0 + MINUTE), "cancelled", "released: cancellable again");
  assert.equal(store.cancelWakeup("s1", first.id, T0 + MINUTE), "not_found");
  assert.equal(store.cancelWakeup("s2", second.id, T0 + MINUTE), "not_found", "another session's wake-up");
  assert.ok(store.claimWakeup(second.id, T0));
  const past = T0 + store.CLAIM_MS + 1;
  assert.equal(store.triggerWakeupNow("s1", second.id, past - 1), "sending");
  assert.equal(store.triggerWakeupNow("s1", second.id, past), "triggered", "once the claim has expired");
  const row = store.listPendingWakeups("s1")[0];
  assert.equal(row.early, true);
  assert.equal(row.dueAt, T0 + 20 * MINUTE, "the planned time stays");
  assert.deepEqual(store.dueWakeups(past).map((wakeup) => wakeup.id), [second.id], "an early wake-up is due at once");
  assert.equal(store.nextFutureDueAt(past), null, "an early wake-up is due, not future");
  assert.equal(store.triggerWakeupNow("s1", second.id, past), "triggered", "triggering again changes nothing");
  assert.equal(store.cancelWakeup("s1", second.id, past), "cancelled", "an early wake-up stays cancellable until a server sends it");
  assert.deepEqual(store.listPendingWakeups("s1"), []);
});

test("sent rows are pruned 48 h after they were sent, and not a moment sooner", (t) => {
  const { other } = isolated(t);
  const sent = add("s2", T0 + MINUTE, { requestId: "sent" });
  const pending = add("s2", T0 + MINUTE, { requestId: "pending" });
  assert.equal(store.markWakeupSent(sent.id, T0 + MINUTE), true);
  const row = other().prepare("SELECT sent_at FROM wakeups WHERE id = ?");
  store.sweepWakeups(T0 + MINUTE + store.KEEP_SENT_MS - 1);
  assert.equal(row.get(sent.id).sent_at, T0 + MINUTE, "a sent row counts towards the daily limit for 48 h");
  store.sweepWakeups(T0 + MINUTE + store.KEEP_SENT_MS);
  assert.equal(row.get(sent.id).sent_at, T0 + MINUTE);
  store.sweepWakeups(T0 + MINUTE + store.KEEP_SENT_MS + 1);
  assert.equal(row.get(sent.id), null, "then it is pruned");
  assert.equal(row.get(pending.id).sent_at, null, "a pending row is never pruned");
});

test("a claim older than the outbox remembers is marked sent by the sweep, never sent again; a younger one is due again", (t) => {
  const { other } = isolated(t);
  const stale = add("s1", T0 + MINUTE, { requestId: "stale" });
  const recent = add("s1", T0 + MINUTE, { requestId: "recent" });
  const sweepAt = T0 + MINUTE + store.STALE_CLAIM_MS + 1;
  assert.ok(store.claimWakeup(stale.id, T0 + MINUTE));
  assert.ok(store.claimWakeup(recent.id, sweepAt - store.CLAIM_MS - 1));
  store.sweepWakeups(sweepAt - 1);
  assert.deepEqual(store.dueWakeups(sweepAt - 1).map((row) => row.id), [stale.id], "the younger claim is still live");
  store.sweepWakeups(sweepAt);
  assert.deepEqual(store.dueWakeups(sweepAt).map((row) => row.id), [recent.id], "the stale one is marked sent, not sent again; the younger abandoned claim is due");
  const row = other().prepare("SELECT sent_at FROM wakeups WHERE id = ?");
  assert.equal(row.get(stale.id).sent_at, sweepAt, "marked sent by the sweep");
  assert.equal(row.get(recent.id).sent_at, null);
});

test("the same tool call answers its wake-up; cancel and replay make a new one", (t) => {
  isolated(t);
  const input = { sessionId: "s1", requestId: "call-1", dueAt: T0 + 5 * MINUTE, note: "n", advisor: true, now: T0 };
  const first = store.addWakeup(input);
  assert.equal(first.kind, "added");
  assert.equal(first.wakeup.advisor, 1);
  assert.equal(store.addWakeup({ ...input, note: "changed", dueAt: T0 + DAY }).kind, "existing");
  assert.equal(store.addWakeup({ ...input, note: "changed", dueAt: T0 + DAY }).wakeup.id, first.wakeup.id);
  assert.equal(store.findWakeupByRequest("s1", "call-1").id, first.wakeup.id);
  assert.equal(store.findWakeupByRequest("s2", "call-1"), undefined);
  assert.equal(store.cancelWakeup("s1", first.wakeup.id, T0 + MINUTE), "cancelled");
  assert.equal(store.findWakeupByRequest("s1", "call-1"), undefined);
  assert.notEqual(store.addWakeup(input).wakeup.id, first.wakeup.id);
});

test("limits: 10 pending per session, 48 sent to one session within 24 h", (t) => {
  isolated(t);
  for (let n = 1; n <= 10; n++) assert.equal(store.addWakeup({ sessionId: "s1", requestId: `p${n}`, dueAt: T0 + n * MINUTE, note: "n", advisor: null, now: T0 }).kind, "added");
  assert.equal(store.addWakeup({ sessionId: "s1", requestId: "p11", dueAt: T0 + 20 * MINUTE, note: "n", advisor: null, now: T0 }).kind, "limit");
  assert.equal(store.addWakeup({ sessionId: "s2", requestId: "p11", dueAt: T0 + 20 * MINUTE, note: "n", advisor: null, now: T0 }).kind, "added", "another session is not affected");
  store.removeSessionWakeups("s1");
  for (let n = 1; n <= store.MAX_SENT_PER_DAY; n++) {
    const { wakeup } = store.addWakeup({ sessionId: "s1", requestId: `s${n}`, dueAt: T0 + n * MINUTE, note: "n", advisor: null, now: T0 + n });
    assert.equal(store.markWakeupSent(wakeup.id, T0 + n + 1), true);
  }
  assert.equal(store.addWakeup({ sessionId: "s1", requestId: "s49", dueAt: T0 + 30 * MINUTE, note: "n", advisor: null, now: T0 + store.MAX_SENT_PER_DAY + 2 }).kind, "daily");
  assert.equal(store.addWakeup({ sessionId: "s1", requestId: "s49", dueAt: T0 + 30 * MINUTE, note: "n", advisor: null, now: T0 + DAY + 2 }).kind, "added", "the first of the 48 is older than 24 h by then");
});

test("a session move carries its wake-ups; a collision on the unique key keeps one row per call and throws nothing", (t) => {
  const { path } = isolated(t);
  store.renameSessionWakeups("old", "new");
  assert.equal(existsSync(path), false, "a move in an agent dir without wake-ups creates no store");
  const moved = add("old", T0 + MINUTE, { requestId: "r1" });
  const kept = add("old", T0 + 2 * MINUTE, { requestId: "r2" });
  const unkeyed = add("old", T0 + 3 * MINUTE, { requestId: null });
  // The new id already has a row for the same call (a replay that landed before the move followed).
  const alreadySent = add("new", T0 + MINUTE, { requestId: "r1" });
  assert.equal(store.markWakeupSent(alreadySent.id, T0 + MINUTE), true);
  assert.doesNotThrow(() => store.renameSessionWakeups("old", "new"));
  assert.deepEqual(store.listPendingWakeups("old"), []);
  assert.deepEqual(new Set(store.listPendingWakeups("new").map((wakeup) => wakeup.requestId)), new Set(["r2", null]));
  assert.equal(store.findWakeupByRequest("new", "r1").id, alreadySent.id, "the sent row of the new id stands for that call");
  assert.ok(!store.listPendingWakeups().some((wakeup) => wakeup.id === moved.id), "the duplicate of an already sent call is not sent twice");
  assert.equal(store.findWakeupByRequest("new", "r2").id, kept.id);
  assert.equal(store.findWakeupByRequest("new", "r2").dueAt, T0 + 2 * MINUTE);
  assert.equal(store.listPendingWakeups("new").some((wakeup) => wakeup.id === unkeyed.id), true, "a row without a call id always moves");
  store.renameSessionWakeups("new", "new");
  assert.equal(store.listPendingWakeups("new").length, 2);
});

test("removeSessionWakeups drops a session's pending and sent rows and nothing of another session", (t) => {
  isolated(t);
  const mine = add("s1", T0 + MINUTE, { requestId: "a" });
  const sent = add("s1", T0 + MINUTE, { requestId: "b" });
  add("s2", T0 + MINUTE, { requestId: "a" });
  store.markWakeupSent(sent.id, T0 + MINUTE);
  store.removeSessionWakeups("s1");
  assert.deepEqual(store.listPendingWakeups("s1"), []);
  assert.equal(store.findWakeupByRequest("s1", "a"), undefined);
  assert.equal(store.findWakeupByRequest("s1", "b"), undefined, "sent rows go too");
  assert.deepEqual(store.listPendingWakeups("s2").map((wakeup) => wakeup.sessionId), ["s2"]);
  assert.equal(mine.sentAt, null);
});

test("every change a page can see reaches the listener; a claim, a release and a sweep do not", (t) => {
  const { other } = isolated(t);
  let changes = 0;
  const detach = store.onWakeupStoreChange(() => { changes++; });
  t.after(detach);
  const wakeup = add("s1", T0 + MINUTE);
  assert.equal(changes, 1);
  store.releaseWakeup(wakeup.id, store.claimWakeup(wakeup.id, T0));
  store.sweepWakeups(T0);
  assert.equal(changes, 1);
  store.triggerWakeupNow("s1", wakeup.id, T0);
  assert.equal(changes, 2);
  store.cancelWakeup("s1", wakeup.id, T0);
  assert.equal(changes, 3);
  const sent = add("s1", T0 + MINUTE, { requestId: "sent" });
  assert.equal(changes, 4);
  store.markWakeupSent(sent.id, T0);
  assert.equal(changes, 5);
  const moved = add("old", T0 + MINUTE, { requestId: "moved" });
  assert.equal(changes, 6);
  store.renameSessionWakeups("old", "s1");
  assert.equal(changes, 7);
  assert.equal(moved.sessionId, "old", "stored rows are snapshots");
  store.renameSessionWakeups("old", "s1");
  assert.equal(changes, 7, "nothing moved, nothing announced");
  store.removeSessionWakeups("s1");
  assert.equal(changes, 8);
  store.removeSessionWakeups("s1");
  assert.equal(changes, 8, "nothing removed, nothing announced");
  // A failing listener is logged and does not stop the others.
  store.onWakeupStoreChange(() => { throw new Error("boom"); });
  let others = 0;
  store.onWakeupStoreChange(() => { others++; });
  add("s1", T0 + MINUTE, { requestId: "after" });
  assert.equal(others, 1);
  // The version moves only when another connection writes.
  const before = store.storeVersion();
  add("s1", T0 + MINUTE, { requestId: "own" });
  assert.deepEqual(store.storeVersion(), before);
  other().prepare("INSERT INTO wakeups (id, session_id, request_id, due_at, created_at, note, early) VALUES ('other', 's9', 'o1', ?, ?, 'n', 0)").run(T0, T0);
  const after = store.storeVersion();
  assert.equal(after.db, before.db);
  assert.notEqual(after.version, before.version);
});

test("a claim is a token: only its holder renews or releases it, and a stale token from before a takeover changes nothing", (t) => {
  const { other } = isolated(t);
  const wakeup = add("s1", T0 + MINUTE);
  const serverA = store.claimWakeup(wakeup.id, T0 + MINUTE);
  assert.ok(serverA);
  const serverB = store.claimWakeup(wakeup.id, T0 + MINUTE + store.CLAIM_MS + 1);
  assert.ok(serverB, "A's claim expired: B takes the row over");
  assert.notEqual(serverA.id, serverB.id);
  store.releaseWakeup(wakeup.id, serverA);
  assert.equal(store.cancelWakeup("s1", wakeup.id, T0 + MINUTE + store.CLAIM_MS + 1), "sending", "A's late release did not free B's live claim");
  assert.equal(store.renewWakeup(wakeup.id, serverA, T0 + MINUTE + store.CLAIM_MS + 2), null);
  const row = other().prepare("SELECT claimed_at, claim_id FROM wakeups WHERE id = ?");
  assert.deepEqual(row.get(wakeup.id), { claimed_at: serverB.at, claim_id: serverB.id });
  const renewed = store.renewWakeup(wakeup.id, serverB, T0 + MINUTE + store.CLAIM_MS + 30_000);
  assert.ok(renewed);
  assert.deepEqual(row.get(wakeup.id), { claimed_at: renewed.at, claim_id: renewed.id }, "renewed right before a send: a fresh token");
  store.releaseWakeup(wakeup.id, serverB);
  assert.equal(store.cancelWakeup("s1", wakeup.id, renewed.at), "sending", "the token before the renewal is stale too");
  store.releaseWakeup(wakeup.id, renewed);
  assert.deepEqual(row.get(wakeup.id), { claimed_at: null, claim_id: null });
  assert.equal(store.cancelWakeup("s1", wakeup.id, renewed.at), "cancelled");
  // Two claims in one millisecond never share a token.
  const one = add("s1", T0 + MINUTE, { requestId: "one" });
  const two = add("s1", T0 + MINUTE, { requestId: "two" });
  assert.notEqual(store.claimWakeup(one.id, T0).id, store.claimWakeup(two.id, T0).id);
});

test("a claim left by a clock that was set back since blocks nothing: the row is due, cancellable, triggerable and claimable", (t) => {
  const { other } = isolated(t);
  const future = add("s1", T0 + MINUTE, { requestId: "future" });
  const alsoFuture = add("s1", T0 + MINUTE, { requestId: "also" });
  const claim = other().prepare("UPDATE wakeups SET claimed_at = ? WHERE id = ?");
  claim.run(T0 + HOUR, future.id);
  claim.run(T0 + HOUR, alsoFuture.id);
  assert.deepEqual(store.dueWakeups(T0 + MINUTE).map((row) => row.id).sort(), [alsoFuture.id, future.id].sort());
  assert.equal(store.cancelWakeup("s1", future.id, T0 + MINUTE), "cancelled");
  assert.equal(store.triggerWakeupNow("s1", alsoFuture.id, T0 + MINUTE), "triggered");
  assert.ok(store.claimWakeup(alsoFuture.id, T0 + MINUTE), "taken over at once");
});

test("a live claim made by a server whose clock reads up to CLAIM_MS ahead of ours is no clock set back: it is respected, and a cancel says sending", (t) => {
  const { other } = isolated(t);
  const wakeup = add("s1", T0);
  const claimedAt = T0 + 5 * MINUTE;
  other().prepare("UPDATE wakeups SET claimed_at = ?, claim_id = ? WHERE id = ?").run(claimedAt, "other-server", wakeup.id);
  // Both servers fire late; ours reads the clock a millisecond behind the other, then CLAIM_MS behind.
  for (const now of [claimedAt - 1, claimedAt - store.CLAIM_MS]) {
    assert.deepEqual(store.dueWakeups(now), []);
    assert.equal(store.claimWakeup(wakeup.id, now), null, "not taken over");
    assert.equal(store.cancelWakeup("s1", wakeup.id, now), "sending");
    assert.equal(store.triggerWakeupNow("s1", wakeup.id, now), "sending");
  }
  // One millisecond more and the other clock was set back: the row is free again.
  const setBack = claimedAt - store.CLAIM_MS - 1;
  assert.deepEqual(store.dueWakeups(setBack).map((row) => row.id), [wakeup.id]);
  assert.equal(store.cancelWakeup("s1", wakeup.id, setBack), "cancelled");
});
