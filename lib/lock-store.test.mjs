import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import {
  LOCK_STORAGE_KEY,
  applyLockFrame,
  isHidden,
  lockEpoch,
  lockNow,
  matchLockAnswer,
  readLock,
  resetLockStoreForTests,
} from "./lock-store.ts";

const realNow = Date.now;
const realSetTimeout = globalThis.setTimeout;
/** Ops the store sent to `/api/lock`. */
let posted = [];
/** What `GET /api/lock` answers. */
let serverStatus;

function status(overrides = {}) {
  return {
    configured: true, unlocked: true, autoLockMinutes: 30, remainingMs: 30 * 60_000,
    ids: ["secret"], sessions: ["secret"], workspaces: [], working: 0, waiting: 0, ...overrides,
  };
}
const lockedStatus = () => status({ unlocked: false, remainingMs: null, sessions: [], workspaces: [] });

beforeEach(() => {
  posted = [];
  serverStatus = status();
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "/api/lock");
    if (init?.method === "POST") posted.push(JSON.parse(init.body));
    return Response.json(serverStatus);
  };
});
afterEach(() => {
  Date.now = realNow;
  globalThis.setTimeout = realSetTimeout;
  resetLockStoreForTests();
  localStorage.clear();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const later = (ms) => {
  const at = realNow() + ms;
  Date.now = () => at;
};
const touch = () => window.dispatchEvent(new window.Event("pointerdown"));

test("a page that slept past its deadline locks on the first input, before that input reads anything", () => {
  applyLockFrame(status({ remainingMs: 60_000 }));
  serverStatus = lockedStatus();
  assert.equal(isHidden("secret"), false);

  later(61_000);
  touch();
  assert.equal(readLock().locked, true);
  assert.equal(isHidden("secret"), true);
  assert.deepEqual(posted, [], "the overdue input must not extend the unlock");
});

test("a tab that wakes with an old deadline keeps the unlock another tab has extended since", async () => {
  applyLockFrame(status({ remainingMs: 60_000 }));
  // The other tab's write, whose `storage` event has not arrived yet.
  localStorage.setItem(LOCK_STORAGE_KEY, JSON.stringify({ configured: true, unlocked: true, deadline: realNow() + 30 * 60_000, ids: ["secret"] }));

  later(61_000);
  document.dispatchEvent(new window.Event("visibilitychange"));
  assert.equal(readLock().locked, false);
  assert.equal(JSON.parse(localStorage.getItem(LOCK_STORAGE_KEY)).unlocked, true, "the other tab is not locked either");
});

test("a lock request that gets no answer is given up and sent again", async () => {
  applyLockFrame(status({ autoLockMinutes: null, remainingMs: null }));
  globalThis.fetch = (url, init) => new Promise((_, reject) => {
    posted.push(JSON.parse(init.body));
    init.signal.addEventListener("abort", () => reject(new Error("aborted")));
  });
  // The 15 s limit and the 5 s wait before the next try, shortened.
  globalThis.setTimeout = (run, ms, ...rest) => realSetTimeout(run, ms >= 5_000 ? 1 : ms, ...rest);
  lockNow();
  await new Promise((resolve) => realSetTimeout(resolve, 50));
  assert.ok(posted.length >= 2);
  assert.deepEqual(posted[1], { op: "lock" });
});

test("a reload after the deadline starts locked with the protected ids, without asking the server first", () => {
  localStorage.setItem(LOCK_STORAGE_KEY, JSON.stringify({ configured: true, unlocked: true, deadline: realNow() - 1_000, ids: ["secret"] }));
  serverStatus = lockedStatus();
  assert.equal(readLock().locked, true);
  assert.equal(isHidden("secret"), true);
  assert.equal(isHidden("other"), false);
});

test("a lock in another tab of this browser locks this one", () => {
  applyLockFrame(status());
  assert.equal(readLock().locked, false);
  const epoch = lockEpoch();

  const newValue = JSON.stringify({ configured: true, unlocked: false, deadline: null, ids: ["secret", "fresh"] });
  window.dispatchEvent(new window.StorageEvent("storage", { key: LOCK_STORAGE_KEY, newValue }));

  assert.equal(readLock().locked, true);
  assert.equal(isHidden("fresh"), true);
  assert.notEqual(lockEpoch(), epoch, "lists read unlocked are read again");
});

test("a list answer that left before the lock, or claims unlocked while locked, is dropped", async () => {
  applyLockFrame(status());
  const before = lockEpoch();
  applyLockFrame(lockedStatus());
  serverStatus = lockedStatus();

  assert.equal(matchLockAnswer(status(), before), false);
  assert.equal(matchLockAnswer(status(), lockEpoch()), false);
  await settle();
  assert.equal(readLock().locked, true);
  assert.equal(isHidden("secret"), true);
});

test("a locked answer locks the page before its list is shown", () => {
  applyLockFrame(status());
  assert.equal(matchLockAnswer(lockedStatus(), lockEpoch()), true);
  assert.equal(readLock().locked, true);
});

test("using the page keeps it unlocked with at most one message a minute", async () => {
  applyLockFrame(status());
  touch();
  touch();
  await settle();
  assert.deepEqual(posted, [{ op: "touch" }]);

  later(59_000);
  touch();
  await settle();
  assert.equal(posted.length, 1);

  later(61_000);
  touch();
  await settle();
  assert.equal(posted.length, 2);
});

test("a browser with no auto-lock sends no keep-alive", async () => {
  applyLockFrame(status({ autoLockMinutes: null, remainingMs: null }));
  touch();
  await settle();
  assert.deepEqual(posted, []);
});
