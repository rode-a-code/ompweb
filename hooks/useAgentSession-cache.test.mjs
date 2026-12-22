import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { fakeIndexedDB } from "../tests/fake-indexeddb.mjs";
import React from "react";
const { act, cleanup, fireEvent, render, renderHook, within } = await import("@testing-library/react/pure.js");

// The chat hook opens a session from this browser's saved tip view while the
// server's answer is in flight. These tests mount the real hook against a fake
// worker + fetch router and a fake IndexedDB, and watch what the screen holds
// (`cacheState`, `messages`, `loading`, `error`) and what the cache keeps.

/** The tab<->worker protocol, minus any stream: `posted` records what the hook asked the worker for. */
class FakeSharedWorker {
  constructor() {
    this.port = {
      onmessage: null,
      start() {},
      postMessage: (message) => {
        world.posted.push(message);
        if (message.op === "cmd") {
          queueMicrotask(() => this.port.onmessage?.({ data: { cmd: message.n, recvAt: null, repliedAt: null, attempts: 1, deduped: false, behindBytes: 0, status: 200, body: { success: true, data: {} } } }));
        } else if (message.op === "outbox_reconcile") {
          queueMicrotask(() => this.port.onmessage?.({ data: { outboxReconciled: message.n } }));
        } else if (message.op === "outbox_drop") {
          queueMicrotask(() => this.port.onmessage?.({ data: { outboxDropped: message.n } }));
        }
      },
    };
  }
}

const world = {
  posted: [],
  calls: [],
  sessions: new Map(), // sid -> { leafId, messages, entryIds } the server answers with
  /** Test-owned answer to `GET /api/sessions/{id}`; null serves `world.sessions`. */
  loadAnswer: null,
};

function sessionBody(sid, f) {
  return {
    sessionId: sid, filePath: "/fixture/session.jsonl", tree: [], leafId: f.leafId,
    context: { todoPhases: [], thinkingLevel: "off", model: null, ...f },
  };
}

async function fetchStub(url, init = {}) {
  const method = (init.method ?? "GET").toUpperCase();
  const u = String(url);
  world.calls.push({ method, url: u });
  let m;
  if ((m = u.match(/\/api\/sessions\/([^/?#]+)\/state/))) return Response.json({ running: false, state: {}, outboxScope: "test-scope" });
  if (/\/api\/sessions\/[^/?#]+\/subagents/.test(u)) return Response.json({ subagents: [] });
  if ((m = u.match(/\/api\/sessions\/([^/?#]+)\/context/)) && method === "GET") {
    const sid = decodeURIComponent(m[1]);
    const f = world.sessions.get(sid);
    if (!f) return Response.json({}, { status: 404 });
    const context = { todoPhases: [], thinkingLevel: "off", model: null, ...f };
    return Response.json({ context, sessionId: sid, leafId: f.leafId });
  }
  if ((m = u.match(/\/api\/sessions\/([^/?#]+)/)) && method === "GET") {
    const sid = decodeURIComponent(m[1]);
    if (world.loadAnswer) return await world.loadAnswer(sid);
    const f = world.sessions.get(sid);
    return f ? Response.json(sessionBody(sid, f)) : Response.json({}, { status: 404 });
  }
  if (/^\/api\/models/.test(u)) return Response.json({ models: {}, modelList: [], defaultModel: null });
  if (u.match(/\/api\/agent\/([^/?#]+)/)) return method === "POST" ? Response.json({ success: true, data: {} }) : Response.json({ running: false, state: {} });
  return Response.json({}, { status: 404 });
}

const overrides = [
  [globalThis, "SharedWorker", { value: FakeSharedWorker }],
  [globalThis, "fetch", { value: fetchStub }],
  [globalThis, "ResizeObserver", { value: class { observe() {} disconnect() {} } }],
  [window, "matchMedia", { value: (media) => Object.assign(new window.EventTarget(), { matches: false, media }) }],
  [globalThis, "CSS", { value: globalThis.CSS ?? { escape: (value) => value } }],
  [window.HTMLElement.prototype, "scrollIntoView", { value() {} }],
  [document, "fonts", { value: new window.EventTarget() }],
].map(([target, key, replacement]) => ({ target, key, replacement, original: Object.getOwnPropertyDescriptor(target, key) }));

const { useAgentSession } = await import("./useAgentSession.ts");
const { getCachedContext, putCachedContext, SESSION_CACHE_ENABLED_KEY } = await import("../lib/session-cache.ts");
const { ChatWindow } = await import("../components/ChatWindow.tsx");
const { translate } = await import("../lib/i18n/index.tsx");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function settle(ms = 80) {
  await act(async () => { await sleep(ms); });
}

let originalIdb;
beforeEach(() => {
  world.posted.length = 0;
  world.calls.length = 0;
  world.sessions.clear();
  world.loadAnswer = null;
  localStorage.clear();
  sessionStorage.clear();
  originalIdb = globalThis.indexedDB;
  globalThis.indexedDB = fakeIndexedDB();
  for (const { target, key, replacement } of overrides) Object.defineProperty(target, key, { configurable: true, ...replacement });
});
afterEach(async () => {
  await act(async () => { cleanup(); });
  globalThis.indexedDB = originalIdb;
  for (const { target, key, original } of overrides) {
    if (original) Object.defineProperty(target, key, original);
    else delete target[key];
  }
  localStorage.clear();
});

const user = (text, timestamp = 1) => ({ role: "user", content: text, timestamp });
const reply = (text, timestamp = 2) => ({ role: "assistant", content: [{ type: "text", text }], timestamp, stopReason: "stop" });
const toolResult = (timestamp = 3) => ({ role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false, timestamp });
const textOf = (message) => (typeof message.content === "string" ? message.content : message.content.map((block) => block.text ?? "").join(""));
const texts = (messages) => messages.map(textOf);

function viewOf(sid, messages) {
  return {
    sessionId: sid, filePath: "/fixture/session.jsonl", tree: [], leafId: `e${messages.length}`,
    context: { messages, entryIds: messages.map((_, index) => `e${index + 1}`), todoPhases: [], thinkingLevel: "off", model: null },
  };
}
function serve(sid, messages) {
  world.sessions.set(sid, { leafId: `e${messages.length}`, messages, entryIds: messages.map((_, index) => `e${index + 1}`) });
}
async function saved(sid, messages) {
  await putCachedContext({ sessionId: sid, data: viewOf(sid, messages) });
}
function sessionInfo(sid) {
  return { id: sid, path: "", cwd: "/workspace", name: `session ${sid}`, created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z", messageCount: 1, firstMessage: "q" };
}

let changeLeaf = null;
async function mount(sid = "s1") {
  const session = sessionInfo(sid);
  const view = renderHook(() => useAgentSession({
    session, newSessionCwd: null,
    onBranchDataChange: (_tree, _leaf, handler) => { changeLeaf = handler; },
  }));
  await settle();
  return view;
}
/** Mounts without waiting for the load: the saved view's read is the only thing let through. */
async function mountEarly(sid = "s1") {
  const session = sessionInfo(sid);
  const view = renderHook(() => useAgentSession({ session, newSessionCwd: null }));
  await settle(30);
  return view;
}
const networkDown = () => { throw new TypeError("Failed to fetch"); };

test("a saved view paints without the loading screen while the server answers, then the live page replaces it wholesale", async () => {
  await saved("s1", [user("old question"), reply("old answer")]);
  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  const { result } = await mountEarly();
  assert.equal(result.current.loading, false, "no blocking loading screen");
  assert.equal(result.current.cacheState, "cached");
  assert.equal(typeof result.current.cachedAt, "number");
  assert.deepEqual(texts(result.current.messages), ["old question", "old answer"]);
  assert.equal(result.current.error, null);

  serve("s1", [user("old question"), reply("old answer"), user("new question"), reply("new answer")]);
  held.resolve(Response.json(sessionBody("s1", world.sessions.get("s1"))));
  await settle();
  assert.equal(result.current.cacheState, "live");
  assert.equal(result.current.cachedAt, null);
  assert.equal(result.current.loading, false);
  assert.deepEqual(texts(result.current.messages), ["old question", "old answer", "new question", "new answer"]);
});

test("a saved view never reaches the outbox: no reconcile, drop or add until the server has answered", async () => {
  await saved("s1", [user("q"), reply("a")]);
  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  const { result } = await mountEarly();
  assert.equal(result.current.cacheState, "cached");
  assert.deepEqual(world.posted.filter((message) => String(message.op).startsWith("outbox_")), [], "hydration is display state only");
  held.resolve(Response.json({}, { status: 404 }));
  await settle();
});

test("a saved view that looks mid-run is not shown as a running turn", async () => {
  await saved("s1", [user("q"), toolResult()]);
  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  const { result } = await mountEarly();
  assert.equal(result.current.cacheState, "cached");
  assert.equal(result.current.externalRunActive, false, "running state comes from the server, never from the saved tail");
  assert.equal(result.current.agentRunning, false);
  serve("s1", [user("q"), toolResult()]);
  held.resolve(Response.json(sessionBody("s1", world.sessions.get("s1"))));
  await settle();
  assert.equal(result.current.cacheState, "live");
  assert.equal(result.current.externalRunActive, true, "the live transcript still derives it as before");
});

test("a failed load keeps the saved view read-only (stale) instead of the error screen", async () => {
  await saved("s1", [user("q"), reply("a")]);
  world.loadAnswer = networkDown;
  const { result } = await mount();
  assert.equal(result.current.cacheState, "stale");
  assert.equal(result.current.error, null);
  assert.equal(result.current.loading, false);
  assert.deepEqual(texts(result.current.messages), ["q", "a"]);
  assert.equal(typeof result.current.cachedAt, "number");
});

test("a load that fails before the saved view is read still ends stale, never on the error screen", async () => {
  await saved("s1", [user("q"), reply("a")]);
  world.loadAnswer = networkDown; // answers in the first microtask, ahead of the IndexedDB read
  const { result } = await mountEarly();
  assert.equal(result.current.cacheState, "stale");
  assert.equal(result.current.error, null);
});

test("without a saved view a failed load is the error screen, as before", async () => {
  world.loadAnswer = networkDown;
  const { result } = await mount();
  assert.equal(result.current.cacheState, "live");
  assert.match(result.current.error ?? "", /Failed to fetch/);
  assert.equal(result.current.loading, false);
  assert.deepEqual(result.current.messages, []);
});

test("retrying from stale shows 'cached' again (not the loading screen) and the live answer ends it", async () => {
  await saved("s1", [user("q"), reply("a")]);
  world.loadAnswer = networkDown;
  const { result } = await mount();
  assert.equal(result.current.cacheState, "stale");

  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  await act(async () => { result.current.retrySession(); });
  assert.equal(result.current.cacheState, "cached");
  assert.equal(result.current.loading, false);

  serve("s1", [user("q"), reply("a"), user("later"), reply("answer")]);
  held.resolve(Response.json(sessionBody("s1", world.sessions.get("s1"))));
  await settle();
  assert.equal(result.current.cacheState, "live");
  assert.deepEqual(texts(result.current.messages), ["q", "a", "later", "answer"]);
});

test("a stale view retries by itself when the browser comes back online", async () => {
  await saved("s1", [user("q"), reply("a")]);
  world.loadAnswer = networkDown;
  const { result } = await mount();
  assert.equal(result.current.cacheState, "stale");
  serve("s1", [user("q"), reply("a"), user("back"), reply("online")]);
  world.loadAnswer = null;
  await act(async () => { window.dispatchEvent(new window.Event("online")); });
  await settle();
  assert.equal(result.current.cacheState, "live");
  assert.deepEqual(texts(result.current.messages), ["q", "a", "back", "online"]);
});

test("a 404 clears the view and forgets the saved copy", async () => {
  await saved("s1", [user("q"), reply("a")]);
  world.loadAnswer = () => Response.json({}, { status: 404 });
  const { result } = await mount();
  assert.equal(result.current.cacheState, "live");
  assert.equal(result.current.data, null);
  assert.deepEqual(result.current.messages, []);
  assert.deepEqual(result.current.entryIds, []);
  assert.equal(result.current.error, null);
  assert.equal(await getCachedContext("s1"), null);
});

test("a 404 that beats the saved view's read still shows nothing", async () => {
  await saved("s1", [user("q"), reply("a")]);
  world.loadAnswer = () => Response.json({}, { status: 404 });
  const { result } = await mountEarly();
  assert.deepEqual(result.current.messages, []);
  assert.equal(result.current.data, null);
  assert.equal(await getCachedContext("s1"), null);
});

test("a password_required 401 clears the whole cache and leaves the screen without an error", async () => {
  await saved("s1", [user("q"), reply("a")]);
  await saved("other", [user("x")]);
  world.loadAnswer = () => Response.json({ error: "Password required", code: "password_required" }, { status: 401 });
  const { result } = await mount();
  assert.equal(await getCachedContext("s1"), null);
  assert.equal(await getCachedContext("other"), null);
  assert.equal(result.current.error, null);
});

test("another 401 is an ordinary failed load and keeps the cache", async () => {
  await saved("s1", [user("q"), reply("a")]);
  world.loadAnswer = () => Response.json({ error: "nope" }, { status: 401 });
  const { result } = await mount();
  assert.equal(result.current.cacheState, "stale");
  assert.ok(await getCachedContext("s1"));
});

test("a successful load saves the tip view for the next open", async () => {
  serve("s1", [user("q"), reply("a")]);
  await mount();
  const cached = await getCachedContext("s1");
  assert.deepEqual(texts(cached.data.context.messages), ["q", "a"]);
  assert.deepEqual(cached.data.context.entryIds, ["e1", "e2"]);
});

test("an empty transcript is not saved", async () => {
  serve("s1", []);
  await mount();
  assert.equal(await getCachedContext("s1"), null);
});

test("the saved view is never written back while it is only the cache on screen", async () => {
  await saved("s1", [user("q"), reply("a")]);
  const before = (await getCachedContext("s1")).savedAt;
  await sleep(5);
  world.loadAnswer = networkDown;
  const { result } = await mount();
  assert.equal(result.current.cacheState, "stale");
  assert.equal((await getCachedContext("s1")).savedAt, before, "hydrating or going stale rewrites nothing");
});

test("a branch view does not replace the saved tip", async () => {
  serve("s1", [user("q"), reply("a"), user("q2"), reply("a2")]);
  const { result } = await mount();
  assert.deepEqual(texts((await getCachedContext("s1")).data.context.messages), ["q", "a", "q2", "a2"]);
  assert.equal(typeof changeLeaf, "function");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (/\/context/.test(u) && /leafId=e2/.test(u)) {
      const branch = { leafId: "e2", messages: [user("q"), reply("a")], entryIds: ["e1", "e2"] };
      return Response.json({ context: { todoPhases: [], thinkingLevel: "off", model: null, ...branch }, sessionId: "s1", leafId: "e2" });
    }
    return originalFetch(url, init);
  };
  await act(async () => { changeLeaf("e2"); });
  await settle();
  globalThis.fetch = originalFetch;
  assert.deepEqual(texts(result.current.messages), ["q", "a"], "the branch is what the screen shows");
  assert.deepEqual(texts((await getCachedContext("s1")).data.context.messages), ["q", "a", "q2", "a2"], "the cache keeps the tip");
});

test("with the cache turned off nothing is read or written and the load is the one it always was", async () => {
  await saved("s1", [user("old"), reply("old answer")]);
  localStorage.setItem(SESSION_CACHE_ENABLED_KEY, "false");
  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  const { result } = await mountEarly();
  assert.equal(result.current.cacheState, "live");
  assert.equal(result.current.loading, true, "the loading screen, as without a cache");
  assert.deepEqual(result.current.messages, []);
  serve("s1", [user("fresh"), reply("answer")]);
  held.resolve(Response.json(sessionBody("s1", world.sessions.get("s1"))));
  await settle();
  assert.deepEqual(texts(result.current.messages), ["fresh", "answer"]);
  localStorage.removeItem(SESSION_CACHE_ENABLED_KEY);
  assert.deepEqual(texts((await getCachedContext("s1")).data.context.messages), ["old", "old answer"], "nothing was written while it was off");
});

test("with an empty cache the load, its screens and its requests are unchanged", async () => {
  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  const { result } = await mountEarly();
  assert.equal(result.current.loading, true);
  assert.equal(result.current.cacheState, "live");
  assert.equal(result.current.cachedAt, null);
  serve("s1", [user("q"), reply("a")]);
  held.resolve(Response.json(sessionBody("s1", world.sessions.get("s1"))));
  await settle();
  assert.equal(result.current.loading, false);
  assert.equal(result.current.cacheState, "live");
  assert.deepEqual(texts(result.current.messages), ["q", "a"]);
  assert.equal(world.calls.filter((call) => /^\/api\/sessions\/s1\?/.test(call.url)).length, 1, "one session load, no extra request for the cache");
});

// ---------------------------------------------------------------------------
// The chat screen on top of the hook: what a saved view says about itself, and what it lets the reader do.
// ---------------------------------------------------------------------------
const postedMessages = () => world.calls.filter((call) => call.method === "POST" && /\/api\/agent\//.test(call.url));

async function mountChat(sid = "s1", { early = false } = {}) {
  const view = render(React.createElement(ChatWindow, { session: sessionInfo(sid), newSessionCwd: null }));
  await settle(early ? 30 : 120);
  return view;
}
async function typeAndSubmit(view, text) {
  const box = view.container.querySelector("textarea");
  assert.ok(box, "the composer is on screen");
  await act(async () => { fireEvent.change(box, { target: { value: text } }); });
  await act(async () => { fireEvent.keyDown(box, { key: "Enter", code: "Enter" }); });
  await settle();
  return box;
}

test("a saved transcript shows an 'updating' pill and holds the composer until the server answers", async () => {
  await saved("s1", [user("old question"), reply("old answer")]);
  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  const view = await mountChat("s1", { early: true });
  assert.ok(within(view.container).queryByText("old answer"), "the saved transcript is on screen");
  assert.equal(within(view.container).queryByText(translate("chatWindow.loadingSession")), null, "no loading screen");
  const pill = view.container.querySelector('[data-cache-state="cached"]');
  assert.ok(pill, "the pill is mounted");
  assert.equal(pill.textContent, translate("sessionCache.updating"));
  await typeAndSubmit(view, "typed too early");
  assert.deepEqual(postedMessages(), [], "nothing is sent from a transcript the server has not confirmed");
  assert.equal(world.posted.some((message) => message.op === "outbox_add"), false);

  serve("s1", [user("old question"), reply("old answer"), reply("fresh", 3)]);
  held.resolve(Response.json(sessionBody("s1", world.sessions.get("s1"))));
  await settle();
  assert.equal(view.container.querySelector("[data-cache-state]"), null, "the pill is gone once the server has answered");
  assert.ok(within(view.container).queryByText("fresh"));
});

test("an unreachable server leaves the saved transcript under an offline banner with Retry, and the composer read-only", async () => {
  await saved("s1", [user("old question"), reply("old answer")]);
  world.loadAnswer = networkDown;
  const view = await mountChat();
  const banner = view.container.querySelector('[data-cache-state="stale"]');
  assert.ok(banner, "the banner is mounted");
  assert.match(banner.textContent, /Offline – showing cached session from /);
  assert.ok(within(view.container).queryByText("old answer"), "the saved transcript stays on screen");
  assert.equal(within(view.container).queryByRole("alert"), null, "no error screen or alert");
  await typeAndSubmit(view, "while offline");
  assert.deepEqual(postedMessages(), [], "nothing is sent while the transcript is only the saved copy");

  world.loadAnswer = null;
  serve("s1", [user("old question"), reply("old answer"), reply("back online", 3)]);
  await act(async () => { fireEvent.click(within(banner).getByRole("button", { name: translate("chatWindow.retry") })); });
  await settle();
  assert.equal(view.container.querySelector("[data-cache-state]"), null);
  assert.ok(within(view.container).queryByText("back online"));
});

test("a transcript the server has answered shows no cache banner and takes input as before", async () => {
  serve("s1", [user("q"), reply("a")]);
  const view = await mountChat();
  assert.equal(view.container.querySelector("[data-cache-state]"), null);
  assert.ok(within(view.container).queryByText("a"));
  await typeAndSubmit(view, "hello");
  assert.ok(world.posted.some((message) => message.op === "outbox_add"), "the same submit is accepted once the server has answered");
});
