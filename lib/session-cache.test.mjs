import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test from "node:test";
import { createHash } from "node:crypto";
import { fakeIndexedDB } from "../tests/fake-indexeddb.mjs";
import { savedRowsText, savedTreeText } from "./saved-check.ts";
import {
  CONTEXT_WRITE_DELAY_MS,
  DEFAULT_CAPS,
  SESSION_CACHE_ENABLED_KEY,
  clearSessionCache,
  dropCachedContext,
  getCachedContext,
  flushScheduledContexts,
  getCachedList,
  getCachedProjects,
  handlePasswordRequired,
  loginUrl,
  planEviction,
  putCachedContext,
  putCachedList,
  putCachedProjects,
  setSessionCacheHidden,
  scheduleCachedContext,
  sessionCacheEnabled,
  sessionCacheKey,
  setSessionCacheEnabled,
} from "./session-cache.ts";

const MIB = 1024 * 1024;

function sessionData(sessionId, text = "hello") {
  return {
    sessionId,
    filePath: `/sessions/${sessionId}.jsonl`,
    tree: [],
    leafId: null,
    context: {
      messages: [{ role: "user", content: text, timestamp: 1 }],
      entryIds: ["e1"],
      thinkingLevel: "off",
      model: null,
    },
  };
}

function installCache(t, { enabled = true } = {}) {
  const idb = fakeIndexedDB();
  const originalIdb = globalThis.indexedDB;
  const originalNow = Date.now;
  globalThis.indexedDB = idb;
  window.localStorage.removeItem(SESSION_CACHE_ENABLED_KEY);
  if (!enabled) window.localStorage.setItem(SESSION_CACHE_ENABLED_KEY, "false");
  let clock = 1_000;
  Date.now = () => ++clock;
  t.after(() => {
    globalThis.indexedDB = originalIdb;
    Date.now = originalNow;
    window.localStorage.removeItem(SESSION_CACHE_ENABLED_KEY);
  });
  return idb;
}

const meta = (key, lastOpenedAt, bytes = 1) => ({ key, lastOpenedAt, bytes });

test("planEviction keeps everything that fits the caps", () => {
  assert.deepEqual(planEviction([meta("a", 1), meta("b", 2)]), []);
  assert.deepEqual(planEviction([]), []);
});

test("planEviction drops the least recently opened transcript past the session cap", () => {
  const entries = Array.from({ length: 13 }, (_, index) => meta(`local:s${index}`, index));
  assert.deepEqual(planEviction(entries), ["local:s0"]);
  assert.deepEqual(planEviction(entries, { ...DEFAULT_CAPS, maxSessions: 10 }).sort(), ["local:s0", "local:s1", "local:s2"]);
});

test("planEviction drops oldest first until the byte cap holds", () => {
  const entries = Array.from({ length: 10 }, (_, index) => meta(`e${index}`, index, 4 * MIB));
  assert.deepEqual(planEviction(entries.slice(0, 9)), ["e0"], "36 MiB sheds the oldest 4 MiB");
  assert.deepEqual(planEviction(entries).sort(), ["e0", "e1"], "40 MiB sheds two");
  assert.deepEqual(planEviction([meta("old", 1, 3 * MIB), meta("new", 3, 3 * MIB)], { ...DEFAULT_CAPS, maxBytes: 4 * MIB }), ["old"]);
});

test("planEviction always drops an entry over the per-entry cap, whatever its age", () => {
  const entries = [meta("big", 9, 4 * MIB + 1), meta("small", 1, MIB)];
  assert.deepEqual(planEviction(entries), ["big"]);
  assert.deepEqual(planEviction([meta("edge", 1, 4 * MIB)]), []);
});

test("planEviction orders equal ages by key so the plan is deterministic", () => {
  const entries = Array.from({ length: 13 }, (_, index) => meta(`local:s${String(index).padStart(2, "0")}`, 5));
  assert.deepEqual(planEviction(entries), ["local:s00"]);
});

test("the cache key names the host, so equal session ids on two hosts stay apart", () => {
  assert.equal(sessionCacheKey(undefined, "s1"), "local:s1");
  assert.equal(sessionCacheKey("laptop", "s1"), "laptop:s1");
});

/** What the server hashes for the rows and tree it built: node's SHA-256 over lib/saved-check.ts's texts. */
function serverCheck(data) {
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const { entryIds, messages } = data.context;
  return { count: messages.length, rows: sha(savedRowsText(entryIds, messages, messages.length)), tree: sha(savedTreeText(data.tree)) };
}

test("a whole view carries the check the server computes for the same answer", async (t) => {
  installCache(t);
  const data = {
    ...sessionData("s1"),
    tree: [{ entry: { id: "e1", type: "message", parentId: null, message: { role: "user", content: "héllo \u{1F600} \ud800" } }, children: [], label: undefined }],
    context: {
      ...sessionData("s1").context,
      messages: [
        { role: "user", content: "héllo \u{1F600} \ud800", timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2, usage: undefined },
      ],
      entryIds: ["e1", "e2"],
    },
  };
  await putCachedContext({ sessionId: "s1", data });
  // The server hashes what it built; the browser stored what arrived as JSON.
  assert.deepEqual((await getCachedContext("s1")).check, serverCheck(JSON.parse(JSON.stringify(data))));
});

test("the check is of the view as it was stored, whatever the caller does with the object afterwards", async (t) => {
  installCache(t);
  const data = sessionData("s1", "stored");
  const expected = serverCheck(data);
  const digest = crypto.subtle.digest;
  t.after(() => { crypto.subtle.digest = digest; });
  crypto.subtle.digest = function (...args) {
    data.context.messages[0].content = "changed while hashing";
    return digest.apply(this, args);
  };
  await putCachedContext({ sessionId: "s1", data });
  const cached = await getCachedContext("s1");
  assert.equal(cached.data.context.messages[0].content, "stored");
  assert.deepEqual(cached.check, expected);
});

test("without crypto.subtle the view is stored without a check", async (t) => {
  installCache(t);
  const subtle = Object.getOwnPropertyDescriptor(crypto, "subtle");
  Object.defineProperty(crypto, "subtle", { configurable: true, value: undefined });
  t.after(() => {
    if (subtle) Object.defineProperty(crypto, "subtle", subtle);
    else delete crypto.subtle;
  });
  await putCachedContext({ sessionId: "s1", data: sessionData("s1") });
  const cached = await getCachedContext("s1");
  assert.ok(cached);
  assert.equal(cached.check, undefined);
});

test("a closing page stores the view before its digest finishes, and adds the check if it still can", async (t) => {
  installCache(t);
  const digest = crypto.subtle.digest;
  t.after(() => {
    crypto.subtle.digest = digest;
    // The page is back: later writes wait for their check again.
    document.dispatchEvent(new window.Event("visibilitychange"));
  });
  const held = Promise.withResolvers();
  crypto.subtle.digest = function (...args) {
    return held.promise.then(() => digest.apply(this, args));
  };
  const data = sessionData("s1", "closing");
  scheduleCachedContext({ sessionId: "s1", data });
  const write = flushScheduledContexts();
  window.dispatchEvent(new window.Event("pagehide"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const early = await getCachedContext("s1");
  assert.equal(early?.data.context.messages[0].content, "closing");
  assert.equal(early.check, undefined);
  held.resolve();
  await write;
  assert.deepEqual((await getCachedContext("s1")).check, serverCheck(data));
});

test("a stored view comes back for its host and session only", async (t) => {
  installCache(t);
  await putCachedContext({ sessionId: "s1", data: sessionData("s1", "local text") });
  await putCachedContext({ sessionId: "s1", hostId: "laptop", data: sessionData("s1", "laptop text") });
  const local = await getCachedContext("s1");
  const laptop = await getCachedContext("s1", "laptop");
  assert.equal(local?.data.context.messages[0].content, "local text");
  assert.equal(local?.hostId, "local");
  assert.equal(laptop?.data.context.messages[0].content, "laptop text");
  assert.equal(laptop?.hostId, "laptop");
  assert.equal(await getCachedContext("s2"), null);
  assert.equal(await getCachedContext("s1", "other"), null);
});

test("a corrupt stored view reads as no cache", async (t) => {
  const idb = installCache(t);
  idb.entries.set("session:local:s1", { id: "session:local:s1", json: "{not json", savedAt: 1 });
  idb.entries.set("session:local:s2", { id: "session:local:s2", json: JSON.stringify({ context: { messages: "x" } }), savedAt: 1 });
  assert.equal(await getCachedContext("s1"), null);
  assert.equal(await getCachedContext("s2"), null);
});

test("writing past 12 sessions evicts the least recently opened transcript and its record", async (t) => {
  const idb = installCache(t);
  for (let index = 0; index < 13; index += 1) await putCachedContext({ sessionId: `s${index}`, data: sessionData(`s${index}`) });
  assert.equal(await getCachedContext("s0"), null, "the oldest view is evicted");
  for (let index = 1; index < 13; index += 1) assert.ok(await getCachedContext(`s${index}`), `s${index} stays`);
  assert.equal(idb.entries.has("session:local:s0"), false);
  assert.equal(idb.entries.get("index").sessions.length, 12);
});

test("rewriting a session refreshes its place in the eviction order", async (t) => {
  installCache(t);
  for (let index = 0; index < 12; index += 1) await putCachedContext({ sessionId: `s${index}`, data: sessionData(`s${index}`) });
  await putCachedContext({ sessionId: "s0", data: sessionData("s0", "again") });
  await putCachedContext({ sessionId: "s12", data: sessionData("s12") });
  assert.ok(await getCachedContext("s0"), "s0 was opened again, so s1 goes first");
  assert.equal(await getCachedContext("s1"), null);
});

test("a view over 4 MiB is not stored and the older copy of that session goes", async (t) => {
  const idb = installCache(t);
  await putCachedContext({ sessionId: "s1", data: sessionData("s1", "small") });
  await putCachedContext({ sessionId: "s2", data: sessionData("s2") });
  await putCachedContext({ sessionId: "s1", data: sessionData("s1", "x".repeat(4 * MIB + 1)) });
  assert.equal(await getCachedContext("s1"), null);
  assert.ok(await getCachedContext("s2"), "other sessions are untouched");
  assert.deepEqual(idb.entries.get("index").sessions.map((entry) => entry.key), ["local:s2"]);
});

test("a view whose strings alone pass 4 MiB is never serialized", async (t) => {
  const idb = installCache(t);
  await putCachedContext({ sessionId: "s1", data: sessionData("s1", "small") });
  const huge = sessionData("s1", "x".repeat(4 * MIB + 1));
  const stringify = JSON.stringify;
  let stringified = 0;
  JSON.stringify = (value, ...rest) => {
    if (value === huge.data || value === huge) stringified += 1;
    return stringify(value, ...rest);
  };
  t.after(() => { JSON.stringify = stringify; });
  await putCachedContext({ sessionId: "s1", data: huge });
  assert.equal(stringified, 0, "the size walk stops the write before the transcript is stringified");
  assert.equal(await getCachedContext("s1"), null, "the older copy of that session still goes");
  assert.deepEqual(idb.entries.get("index").sessions, []);
});

test("the 32 MiB cap evicts older transcripts even below the session cap", async (t) => {
  installCache(t);
  const chunk = "y".repeat(3 * MIB);
  for (let index = 0; index < 11; index += 1) await putCachedContext({ sessionId: `big${index}`, data: sessionData(`big${index}`, chunk) });
  assert.equal(await getCachedContext("big0"), null, "33 MiB does not fit 32 MiB");
  assert.ok(await getCachedContext("big1"));
  assert.ok(await getCachedContext("big10"));
});

test("a view over 4 MiB stores its newest whole turns as a partial tip view", async (t) => {
  const idb = installCache(t);
  const old = "o".repeat(5 * MIB);
  const messages = [
    { role: "user", content: "old question", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: old }], timestamp: 2 },
    { role: "user", content: "q2", timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: "a2" }], timestamp: 4 },
    { role: "user", content: "q3", timestamp: 5 },
    { role: "assistant", content: [{ type: "text", text: "a3" }], timestamp: 6 },
  ];
  const data = {
    ...sessionData("s1"),
    tree: [{ id: "root", children: [] }],
    context: {
      ...sessionData("s1").context,
      messages,
      entryIds: messages.map((_, index) => `e${index + 1}`),
      persistedClientMessageIds: ["c1"],
      resolvedClientMessageIds: ["c2"],
    },
  };
  await putCachedContext({ sessionId: "s1", data });
  const cached = await getCachedContext("s1");
  assert.equal(cached?.partial, true, "the trimmed view is marked partial");
  assert.equal(cached.check, undefined, "a partial view is never a base for the server");
  assert.deepEqual(cached.data.context.entryIds, ["e3", "e4", "e5", "e6"], "only the newest whole turns stay");
  assert.deepEqual(cached.data.context.messages.map((message) => message.content), ["q2", [{ type: "text", text: "a2" }], "q3", [{ type: "text", text: "a3" }]]);
  assert.equal(cached.data.context.persistedClientMessageIds, undefined, "correctness records are not carried");
  assert.deepEqual(cached.data.tree, [], "the full tree is not carried by a partial view");
  assert.ok(idb.entries.get("session:local:s1").partial === true);
  assert.ok(idb.entries.get("index").sessions[0].bytes <= DEFAULT_CAPS.maxEntryBytes, "the trimmed view fits the per-entry cap");
});

test("a trimmed view replaces inline base64 images with a size-matched placeholder", async (t) => {
  installCache(t);
  const header = new Uint8Array(24);
  header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  new DataView(header.buffer).setUint32(16, 800);
  new DataView(header.buffer).setUint32(20, 600);
  const imageData = Buffer.from(header).toString("base64") + "A".repeat(4 * MIB);
  const messages = [
    { role: "user", content: "old question", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "o".repeat(4 * MIB) }], timestamp: 2 },
    { role: "user", content: [{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", data: imageData }], timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: "seen" }], timestamp: 4 },
  ];
  const data = {
    ...sessionData("s1"),
    context: { ...sessionData("s1").context, messages, entryIds: ["e1", "e2", "e3", "e4"] },
  };
  await putCachedContext({ sessionId: "s1", data });
  const cached = await getCachedContext("s1");
  assert.equal(cached?.partial, true);
  assert.deepEqual(cached.data.context.entryIds, ["e3", "e4"]);
  const stored = JSON.stringify(cached.data);
  assert.ok(stored.length < 200_000, "the base64 payload is not stored");
  assert.equal(stored.includes("A".repeat(1000)), false);
  const image = cached.data.context.messages[0].content[1];
  assert.equal(image.type, "image");
  assert.equal(image.data, undefined);
  assert.equal(image.source?.type, "url");
  const svg = decodeURIComponent(image.source.url);
  assert.match(svg, /width="800"/, "the placeholder keeps the image's width");
  assert.match(svg, /height="600"/, "the placeholder keeps the image's height");
  assert.equal(messages[2].content[1].data, imageData, "the live view is not mutated");
});

test("a burst of writes for one session stores the last view once", async (t) => {
  const idb = installCache(t);
  let opens = 0;
  const open = idb.open;
  idb.open = (...args) => {
    opens += 1;
    return open(...args);
  };
  const first = putCachedContext({ sessionId: "s1", data: sessionData("s1", "first") });
  const second = putCachedContext({ sessionId: "s1", data: sessionData("s1", "second") });
  const third = putCachedContext({ sessionId: "s1", data: sessionData("s1", "third") });
  assert.equal(first, second);
  assert.equal(second, third);
  await third;
  assert.equal(opens, 1, "one transaction for the whole burst");
  assert.equal((await getCachedContext("s1"))?.data.context.messages[0].content, "third");
});

test("dropping a session removes its view and index entry, and voids a write still waiting", async (t) => {
  const idb = installCache(t);
  await putCachedContext({ sessionId: "s1", data: sessionData("s1") });
  await putCachedContext({ sessionId: "s2", data: sessionData("s2") });
  await dropCachedContext("s1");
  assert.equal(await getCachedContext("s1"), null);
  assert.ok(await getCachedContext("s2"));
  assert.deepEqual(idb.entries.get("index").sessions.map((entry) => entry.key), ["local:s2"]);
  const pending = putCachedContext({ sessionId: "s3", data: sessionData("s3") });
  await dropCachedContext("s3");
  await pending;
  assert.equal(await getCachedContext("s3"), null, "a drop after a queued write leaves nothing behind");
});

test("the list stores sessions, pins and categories only, never running state", async (t) => {
  const idb = installCache(t);
  const session = { id: "s1", path: "/a/s1.jsonl", cwd: "/a", created: "2026-01-01", modified: "2026-01-02", messageCount: 2, firstMessage: "hi" };
  const categories = { categories: [{ id: "side", name: "Side", letter: "S", color: "amber" }], sessions: { s1: "side" } };
  await putCachedList({ sessions: [session], pinnedSessionIds: ["s1"], categories, runningSessionIds: ["s1"], runningSessions: [{ id: "s1", cwd: "/a" }], etag: 'W/"abc"' });
  const stored = idb.entries.get("list");
  assert.deepEqual(Object.keys(stored).sort(), ["categories", "id", "pinnedSessionIds", "savedAt", "sessions"]);
  const cached = await getCachedList();
  assert.deepEqual(cached?.sessions, [session]);
  assert.deepEqual(cached?.pinnedSessionIds, ["s1"]);
  assert.deepEqual(cached?.categories, categories);
  assert.equal(typeof cached?.savedAt, "number");
});

const listBody = (fields = {}) => JSON.stringify({
  sessions: [{ id: "s1" }], pinnedSessionIds: ["s1"], runningSessionIds: [],
  categories: [{ id: "side", name: "Side", letter: "S", color: "amber" }], sessionCategories: { s1: "side" }, ...fields,
});

test("a list stored with its validator keeps the answer's text and paints from it", async (t) => {
  const idb = installCache(t);
  const answer = { body: listBody(), etag: 'W/"abc"' };
  await putCachedList({ sessions: [{ id: "s1" }], pinnedSessionIds: ["s1"], answer });
  assert.deepEqual(Object.keys(idb.entries.get("list")).sort(), ["body", "etag", "id", "savedAt"]);
  const cached = await getCachedList();
  assert.deepEqual(cached.answer, answer);
  assert.deepEqual(cached.sessions.map((session) => session.id), ["s1"]);
  assert.deepEqual(cached.pinnedSessionIds, ["s1"]);
  assert.deepEqual(cached.categories.sessions, { s1: "side" });
  idb.entries.set("list", { id: "list", body: "{cut off", etag: 'W/"abc"', savedAt: 1 });
  assert.equal(await getCachedList(), null);
});

test("while the lock hides sessions the list is stored as rows and no answer comes back", async (t) => {
  const idb = installCache(t);
  t.after(() => setSessionCacheHidden(null));
  const answer = { body: listBody(), etag: 'W/"abc"' };
  await putCachedList({ sessions: [{ id: "s1" }], pinnedSessionIds: [], answer });
  await setSessionCacheHidden(new Set(["elsewhere"]));
  assert.ok(idb.entries.has("list"), "an answer naming nothing hidden stays");
  assert.equal((await getCachedList()).answer, undefined);
  await putCachedList({ sessions: [{ id: "s1" }], pinnedSessionIds: [], answer });
  assert.equal(idb.entries.get("list").body, undefined);
  assert.equal(idb.entries.get("list").etag, undefined);
});

test("locking drops a stored answer that names a hidden session only among the running ones", async (t) => {
  const idb = installCache(t);
  t.after(() => setSessionCacheHidden(null));
  await putCachedList({ sessions: [], pinnedSessionIds: [], answer: { body: listBody({ runningSessionIds: ["secret-run"] }), etag: '"1"' } });
  await setSessionCacheHidden(new Set(["secret-run"]));
  assert.equal(idb.entries.has("list"), false);
});

test("the list reads as null without a stored copy or with a malformed one", async (t) => {
  const idb = installCache(t);
  assert.equal(await getCachedList(), null);
  idb.entries.set("list", { id: "list", sessions: "nope", savedAt: 1 });
  assert.equal(await getCachedList(), null);
  idb.entries.set("list", { id: "list", sessions: [{ id: "ok" }, { nope: true }], pinnedSessionIds: ["ok", 7], savedAt: 5 });
  const cached = await getCachedList();
  assert.deepEqual(cached?.sessions.map((session) => session.id), ["ok"]);
  assert.deepEqual(cached?.pinnedSessionIds, ["ok"]);
});

test("the workspaces are stored apart from the list, follow the cache flag and go with a clear", async (t) => {
  const idb = installCache(t);
  assert.equal(await getCachedProjects(), null);
  // A list stored without any workspaces (an older cache) stays readable.
  await putCachedList({ sessions: [], pinnedSessionIds: [] });
  assert.equal(await getCachedProjects(), null);
  assert.ok(await getCachedList());

  const projects = [{ path: "/a", pinOrder: 0 }, { path: "pool:p:x", poolId: "p", projectId: "x" }];
  await putCachedProjects(projects);
  assert.deepEqual(await getCachedProjects(), projects);
  assert.ok(await getCachedList(), "writing workspaces leaves the list alone");
  idb.entries.set("projects", { id: "projects", projects: [{ path: "/ok" }, { nope: true }] });
  assert.deepEqual(await getCachedProjects(), [{ path: "/ok" }]);

  setSessionCacheEnabled(false);
  assert.equal(await getCachedProjects(), null);
  await putCachedProjects([{ path: "/while-off" }]);
  assert.deepEqual(idb.entries.get("projects").projects, [{ path: "/ok" }, { nope: true }]);
  setSessionCacheEnabled(true);

  await clearSessionCache();
  assert.equal(await getCachedProjects(), null);
});

test("the cache is on by default and the stored flag turns every read and write off", async (t) => {
  const idb = installCache(t);
  assert.equal(sessionCacheEnabled(), true);
  await putCachedContext({ sessionId: "s1", data: sessionData("s1") });
  await putCachedList({ sessions: [], pinnedSessionIds: [] });
  assert.ok(await getCachedContext("s1"));
  assert.ok(await getCachedList());

  setSessionCacheEnabled(false);
  assert.equal(sessionCacheEnabled(), false);
  assert.equal(window.localStorage.getItem(SESSION_CACHE_ENABLED_KEY), "false");
  assert.equal(await getCachedContext("s1"), null, "a stored view is not read while off");
  assert.equal(await getCachedList(), null);
  const before = structuredClone([...idb.entries]);
  await putCachedContext({ sessionId: "s9", data: sessionData("s9") });
  await putCachedList({ sessions: [{ id: "zzz" }], pinnedSessionIds: [] });
  assert.deepEqual([...idb.entries], before, "nothing is written while off");

  setSessionCacheEnabled(true);
  assert.ok(await getCachedContext("s1"), "turning it back on reads the old copy again until it is cleared");
});

test("turning the cache off before a queued write runs stops that write", async (t) => {
  const idb = installCache(t);
  const pending = putCachedContext({ sessionId: "s1", data: sessionData("s1") });
  setSessionCacheEnabled(false);
  await pending;
  assert.equal(idb.entries.size, 0);
});

test("clearing empties the list and every view and reports how many views it held", async (t) => {
  const idb = installCache(t);
  await putCachedList({ sessions: [], pinnedSessionIds: [] });
  await putCachedContext({ sessionId: "s1", data: sessionData("s1") });
  await putCachedContext({ sessionId: "s2", hostId: "laptop", data: sessionData("s2") });
  assert.equal(await clearSessionCache(), 2);
  assert.equal(idb.entries.size, 0);
  assert.equal(await getCachedList(), null);
  assert.equal(await getCachedContext("s1"), null);
  assert.equal(await clearSessionCache(), 0);
});

test("clearing voids writes that are still queued", async (t) => {
  const idb = installCache(t);
  const pending = putCachedContext({ sessionId: "s1", data: sessionData("s1") });
  await clearSessionCache();
  await pending;
  assert.equal(idb.entries.size, 0);
});

test("without IndexedDB every call settles as a no-op", async (t) => {
  installCache(t);
  globalThis.indexedDB = undefined;
  assert.equal(await getCachedList(), null);
  assert.equal(await getCachedContext("s1"), null);
  await putCachedList({ sessions: [], pinnedSessionIds: [] });
  await putCachedContext({ sessionId: "s1", data: sessionData("s1") });
  await dropCachedContext("s1");
  assert.equal(await clearSessionCache(), 0);
});

test("a failing store never throws into the caller", async (t) => {
  const idb = installCache(t);
  await putCachedContext({ sessionId: "s1", data: sessionData("s1") });
  idb.failWrites = true;
  await putCachedContext({ sessionId: "s2", data: sessionData("s2") });
  await putCachedList({ sessions: [], pinnedSessionIds: [] });
  await dropCachedContext("s1");
  assert.equal(await clearSessionCache(), 0);
  idb.failWrites = false;
  idb.failReads = true;
  assert.equal(await getCachedContext("s1"), null);
  assert.equal(await getCachedList(), null);
  idb.failReads = false;
  assert.ok(await getCachedContext("s1"), "the failed writes left the earlier copy intact");
});

test("a password_required 401 clears the cache and sends the browser to the login page", async (t) => {
  const idb = installCache(t);
  await putCachedContext({ sessionId: "s1", data: sessionData("s1") });
  await putCachedList({ sessions: [], pinnedSessionIds: [] });
  const navigated = [];
  const res = Response.json({ error: "Password required", code: "password_required" }, { status: 401 });
  assert.equal(await handlePasswordRequired(res, (url) => navigated.push(url)), true);
  assert.deepEqual(navigated, ["/login"]);
  assert.equal(idb.entries.size, 0);
});

test("other answers leave the cache and the page alone", async (t) => {
  const idb = installCache(t);
  await putCachedContext({ sessionId: "s1", data: sessionData("s1") });
  const navigated = [];
  const go = (url) => navigated.push(url);
  assert.equal(await handlePasswordRequired(Response.json({ sessions: [] }), go), false);
  assert.equal(await handlePasswordRequired(Response.json({ code: "other" }, { status: 401 }), go), false);
  assert.equal(await handlePasswordRequired(new Response("nope", { status: 401 }), go), false);
  assert.equal(await handlePasswordRequired(Response.json({ code: "password_required" }, { status: 500 }), go), false);
  assert.equal(await handlePasswordRequired({ status: 401 }, go), false, "a body-less answer is not a sign-out");
  assert.deepEqual(navigated, []);
  assert.ok(idb.entries.size > 0);
});

test("the caller can still read the body of a 401 that is not a sign-out", async () => {
  const res = Response.json({ error: "x", code: "other" }, { status: 401 });
  assert.equal(await handlePasswordRequired(res, () => {}), false);
  assert.equal((await res.json()).code, "other");
});

test("the index read and its write happen in one transaction, so two tabs cannot interleave", async (t) => {
  const idb = installCache(t);
  let transactions = 0;
  const open = idb.open;
  idb.open = (...args) => {
    const request = open(...args);
    const db = request.result;
    if (!db.counted) {
      const transaction = db.transaction.bind(db);
      db.transaction = (...transactionArgs) => {
        transactions += 1;
        return transaction(...transactionArgs);
      };
      db.counted = true;
    }
    return request;
  };
  await putCachedContext({ sessionId: "s1", data: sessionData("s1") });
  assert.equal(transactions, 1, "reading the index, writing the record and writing the index share a transaction");
  assert.ok(await getCachedContext("s1"));
});

test("scheduled writes wait out a burst and store the last view once; leaving the page flushes at once", async (t) => {
  installCache(t);
  scheduleCachedContext({ sessionId: "s1", data: sessionData("s1", "first") });
  scheduleCachedContext({ sessionId: "s1", data: sessionData("s1", "second") });
  scheduleCachedContext({ sessionId: "s1", data: sessionData("s1", "third") });
  assert.equal(await getCachedContext("s1"), null, "nothing is serialized on the hot path");
  await new Promise((resolve) => setTimeout(resolve, CONTEXT_WRITE_DELAY_MS + 300));
  assert.equal((await getCachedContext("s1"))?.data.context.messages[0].content, "third");

  scheduleCachedContext({ sessionId: "s2", data: sessionData("s2", "closing") });
  window.dispatchEvent(new window.Event("pagehide"));
  await flushScheduledContexts();
  assert.equal((await getCachedContext("s2"))?.data.context.messages[0].content, "closing", "pagehide writes without waiting");

  scheduleCachedContext({ sessionId: "s3", data: sessionData("s3", "hidden") });
  const visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  t.after(() => visibility ? Object.defineProperty(document, "visibilityState", visibility) : delete document.visibilityState);
  document.dispatchEvent(new window.Event("visibilitychange"));
  await flushScheduledContexts();
  assert.equal((await getCachedContext("s3"))?.data.context.messages[0].content, "hidden");
});

test("a drop, a clear or turning the cache off voids a scheduled write", async (t) => {
  installCache(t);
  scheduleCachedContext({ sessionId: "s1", data: sessionData("s1") });
  scheduleCachedContext({ sessionId: "s2", data: sessionData("s2") });
  await dropCachedContext("s1");
  await flushScheduledContexts();
  assert.equal(await getCachedContext("s1"), null);
  assert.ok(await getCachedContext("s2"), "the other session still goes");

  scheduleCachedContext({ sessionId: "s3", data: sessionData("s3") });
  await clearSessionCache();
  await flushScheduledContexts();
  assert.equal(await getCachedContext("s3"), null);

  setSessionCacheEnabled(false);
  scheduleCachedContext({ sessionId: "s4", data: sessionData("s4") });
  await flushScheduledContexts();
  setSessionCacheEnabled(true);
  assert.equal(await getCachedContext("s4"), null);
});

test("a hung IndexedDB gives reads up after a few seconds instead of holding the screen", async (t) => {
  const idb = installCache(t);
  await putCachedContext({ sessionId: "s1", data: sessionData("s1") });
  idb.hold = true;
  t.after(() => { idb.hold = false; idb.release(); });
  const started = performance.now();
  assert.equal(await getCachedContext("s1"), null);
  assert.equal(await getCachedList(), null);
  assert.ok(performance.now() - started < 8_000, "both reads returned on their own timeout");
});

test("the subagents beside a transcript count towards its size: a transcript that only just fitted is trimmed, not lost", async (t) => {
  installCache(t);
  const data = sessionData("s1", "x".repeat(DEFAULT_CAPS.maxEntryBytes - 2_000));
  data.context.messages.push({ role: "user", content: "newest question", timestamp: 2 });
  data.context.entryIds.push("e2");
  await putCachedContext({ sessionId: "s1", data });
  assert.equal((await getCachedContext("s1")).partial, undefined, "fits on its own");

  const subagents = Array.from({ length: 20 }, (_, index) => ({ id: `a${index}`, agent: "scout", status: "completed", index, source: "history", description: "d".repeat(500), assignment: "secret" }));
  await putCachedContext({ sessionId: "s1", data, subagents });
  const cached = await getCachedContext("s1");
  assert.equal(cached.partial, true);
  assert.equal(cached.data.context.messages.at(-1).content, "newest question");
  assert.equal(cached.subagents.length, 20);
  assert.equal(cached.subagents[0].description.length, 200);
  assert.equal("assignment" in cached.subagents[0] && cached.subagents[0].assignment !== undefined, false);
});

test("a sign-out still reaches the login page when the cache cannot be emptied", async (t) => {
  const idb = installCache(t);
  await putCachedContext({ sessionId: "s1", data: sessionData("s1") });
  idb.hold = true;
  t.after(() => { idb.hold = false; idb.release(); });
  const navigated = [];
  const res = Response.json({ error: "Password required", code: "password_required" }, { status: 401 });
  assert.equal(await handlePasswordRequired(res, (url) => navigated.push(url)), true);
  assert.deepEqual(navigated, ["/login"]);
});

test("the login page is sent the open session so sign-in comes back to it", () => {
  assert.equal(loginUrl({ pathname: "/", search: "?session=s1&host=local" }), "/login?next=%2F%3Fsession%3Ds1%26host%3Dlocal");
  assert.equal(loginUrl({ pathname: "/", search: "" }), "/login");
  assert.equal(loginUrl({ pathname: "/login", search: "?next=%2F" }), "/login", "nothing is carried from another page");
});
