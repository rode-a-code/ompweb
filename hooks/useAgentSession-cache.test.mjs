import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { mock } from "bun:test";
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
    // The transport keeps its first worker for the whole file: tests push channel frames through this port.
    queueMicrotask(() => { world.port = this.port; });
    this.port = {
      onmessage: null,
      start() {},
      postMessage: (message) => {
        world.posted.push(message);
        if (message.op === "cmd") {
          const data = message.type === "get_subagents" ? world.rosterAnswer() : {};
          void Promise.resolve(data).then((value) => this.port.onmessage?.({ data: { cmd: message.n, recvAt: null, repliedAt: null, attempts: 1, deduped: false, behindBytes: 0, status: 200, body: { success: true, data: value } } }));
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
  /** Answers to the reads behind the composer's cards: `/state`, `/subagents` (the session file's) and `get_subagents` (omp's). */
  stateAnswer: () => ({ running: false, state: {} }),
  historyAnswer: () => [],
  rosterAnswer: () => ({}),
};
const emptyCards = { stateAnswer: world.stateAnswer, historyAnswer: world.historyAnswer, rosterAnswer: world.rosterAnswer };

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
  if ((m = u.match(/\/api\/sessions\/([^/?#]+)\/state/))) return Response.json({ ...(await world.stateAnswer()), outboxScope: "test-scope" });
  if (/\/api\/sessions\/[^/?#]+\/subagents/.test(u)) return Response.json({ subagents: await world.historyAnswer() });
  if ((m = u.match(/\/api\/sessions\/([^/?#]+)\/context/)) && method === "GET") {
    const sid = decodeURIComponent(m[1]);
    const f = world.sessions.get(sid);
    if (!f) return Response.json({}, { status: 404 });
    const context = { todoPhases: [], thinkingLevel: "off", model: null, ...f };
    return Response.json({ context, sessionId: sid, leafId: f.leafId });
  }
  if ((m = u.match(/\/api\/sessions\/([^/?#]+)/)) && method === "GET") {
    const sid = decodeURIComponent(m[1]);
    if (world.loadAnswer) return await world.loadAnswer(sid, init.signal);
    const f = world.sessions.get(sid);
    return f ? Response.json(sessionBody(sid, f)) : Response.json({}, { status: 404 });
  }
  if (/^\/api\/models/.test(u)) return Response.json({ models: {}, modelList: [], defaultModel: null });
  if (u.match(/\/api\/agent\/([^/?#]+)/)) return method === "POST"
    ? Response.json({ success: true, data: JSON.parse(init.body).type === "get_subagents" ? await world.rosterAnswer() : {} })
    : Response.json({ running: false, state: {} });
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

// Catch-up (cursor, outbox reconciliation) belongs to the server's answers: the spy counts what reaches it.
// (The namespace is copied first: mock.module rebinds it, so the original function must be held by value.)
const realSync = { ...(await import("./useAgentSession-sync.ts")) };
const catchUpCalls = { seed: 0, history: 0, seededEntryIds: [] };
mock.module("./useAgentSession-sync.ts", () => ({
  ...realSync,
  createSessionCatchUp: (options) => {
    const catchUp = realSync.createSessionCatchUp({
      ...options,
      history: (...args) => {
        catchUpCalls.history += 1;
        return options.history(...args);
      },
    });
    const seed = catchUp.seed;
    catchUp.seed = (...args) => {
      catchUpCalls.seed += 1;
      catchUpCalls.seededEntryIds.push([...(args[0]?.entryIds ?? [])]);
      return seed(...args);
    };
    return catchUp;
  },
}));

const { useAgentSession } = await import("./useAgentSession.ts");
const { flushScheduledContexts, getCachedContext, putCachedContext, SESSION_CACHE_ENABLED_KEY } = await import("../lib/session-cache.ts");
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
  Object.assign(world, emptyCards);
  catchUpCalls.seed = 0;
  catchUpCalls.history = 0;
  catchUpCalls.seededEntryIds.length = 0;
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
async function saved(sid, messages, hostId, { todoPhases = [], subagents } = {}) {
  const data = viewOf(sid, messages);
  await putCachedContext({ sessionId: sid, hostId, data: { ...data, context: { ...data.context, todoPhases } }, subagents });
}
/** The cache as the next open would read it: views the hook scheduled are written first. */
async function cachedView(sid, hostId) {
  await flushScheduledContexts();
  return getCachedContext(sid, hostId);
}
function sessionInfo(sid, hostId) {
  return { id: sid, path: "", cwd: "/workspace", name: `session ${sid}`, created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z", messageCount: 1, firstMessage: "q", ...(hostId ? { hostId } : {}) };
}

let changeLeaf = null;
async function mount(sid = "s1", { hostId, ...options } = {}) {
  const session = sessionInfo(sid, hostId);
  const view = renderHook(() => useAgentSession({
    session, newSessionCwd: null,
    onBranchDataChange: (_tree, _leaf, handler) => { changeLeaf = handler; },
    ...options,
  }));
  await settle();
  return view;
}
/** Mounts without waiting for the load: the saved view's read is the only thing let through. */
async function mountEarly(sid = "s1", { hostId, ...options } = {}) {
  const session = sessionInfo(sid, hostId);
  const view = renderHook(() => useAgentSession({ session, newSessionCwd: null, ...options }));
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

test("a saved view never reaches catch-up or the outbox: no seed, history, reconcile, drop or add until the server has answered", async () => {
  await saved("s1", [user("q"), reply("a")]);
  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  const { result } = await mountEarly();
  assert.equal(result.current.cacheState, "cached");
  assert.deepEqual(world.posted.filter((message) => String(message.op).startsWith("outbox_")), [], "hydration is display state only");
  assert.deepEqual({ seed: catchUpCalls.seed, history: catchUpCalls.history }, { seed: 0, history: 0 }, "the saved copy sets no cursor and commits no history");
  serve("s1", [user("q"), reply("a")]);
  held.resolve(Response.json(sessionBody("s1", world.sessions.get("s1"))));
  await settle();
  assert.equal(result.current.cacheState, "live");
  assert.ok(catchUpCalls.seed > 0, "the spy is wired: the server's answer does seed catch-up");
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

test("a 404 clears the view, forgets the saved copy and tells the shell the session is gone", async () => {
  await saved("s1", [user("q"), reply("a")]);
  world.loadAnswer = () => Response.json({}, { status: 404 });
  const gone = [];
  const { result } = await mount("s1", { onSessionGone: (id) => gone.push(id) });
  assert.equal(result.current.cacheState, "live");
  assert.equal(result.current.data, null);
  assert.deepEqual(result.current.messages, []);
  assert.deepEqual(result.current.entryIds, []);
  assert.equal(result.current.error, null);
  assert.equal(await cachedView("s1"), null);
  assert.deepEqual(gone, ["s1"]);
});

test("a 404 that beats the saved view's read still shows nothing", async () => {
  await saved("s1", [user("q"), reply("a")]);
  world.loadAnswer = () => Response.json({}, { status: 404 });
  const { result } = await mountEarly();
  assert.deepEqual(result.current.messages, []);
  assert.equal(result.current.data, null);
  assert.equal(await cachedView("s1"), null);
});

test("a password_required 401 clears the whole cache and leaves the screen without an error", async () => {
  await saved("s1", [user("q"), reply("a")]);
  await saved("other", [user("x")]);
  world.loadAnswer = () => Response.json({ error: "Password required", code: "password_required" }, { status: 401 });
  const { result } = await mount();
  assert.equal(await cachedView("s1"), null);
  assert.equal(await cachedView("other"), null);
  assert.equal(result.current.error, null);
});

test("another 401 is an ordinary failed load and keeps the cache", async () => {
  await saved("s1", [user("q"), reply("a")]);
  world.loadAnswer = () => Response.json({ error: "nope" }, { status: 401 });
  const { result } = await mount();
  assert.equal(result.current.cacheState, "stale");
  assert.ok(await cachedView("s1"));
});

test("a successful load saves the tip view for the next open", async () => {
  serve("s1", [user("q"), reply("a")]);
  await mount();
  const cached = await cachedView("s1");
  assert.deepEqual(texts(cached.data.context.messages), ["q", "a"]);
  assert.deepEqual(cached.data.context.entryIds, ["e1", "e2"]);
});

test("an empty transcript is not saved", async () => {
  serve("s1", []);
  await mount();
  assert.equal(await cachedView("s1"), null);
});

test("the saved view is never written back while it is only the cache on screen", async () => {
  await saved("s1", [user("q"), reply("a")]);
  const before = (await cachedView("s1")).savedAt;
  await sleep(5);
  world.loadAnswer = networkDown;
  const { result } = await mount();
  assert.equal(result.current.cacheState, "stale");
  assert.equal((await cachedView("s1")).savedAt, before, "hydrating or going stale rewrites nothing");
});

test("a branch view does not replace the saved tip", async () => {
  serve("s1", [user("q"), reply("a"), user("q2"), reply("a2")]);
  const { result } = await mount();
  assert.deepEqual(texts((await cachedView("s1")).data.context.messages), ["q", "a", "q2", "a2"]);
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
  assert.deepEqual(texts((await cachedView("s1")).data.context.messages), ["q", "a", "q2", "a2"], "the cache keeps the tip");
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
  assert.deepEqual(texts((await cachedView("s1")).data.context.messages), ["old", "old answer"], "nothing was written while it was off");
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
const plan = (status) => [{ name: "Build", tasks: [{ content: "write it", status }] }];
const child = (id, fields = {}) => ({ id, agent: "scout", status: "started", index: 0, parentToolCallId: "call", source: "live", ...fields });
const rosterOf = (result) => result.current.subagents.map(({ id, status }) => `${id} ${status}`).sort();
/** The composer's work row on screen (tasks and subagents in one 34 px line), or null without a task or a subagent. */
const rowOf = (view) => view.container.querySelector("[data-work-row]");
/** What the row says: its text in a fixed box, so a change of state that remounts it or moves the chat shows. */
const rowText = (view) => rowOf(view) && `${rowOf(view).style.height} ${rowOf(view).querySelector("button").textContent}`;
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
  assert.equal(view.container.querySelector("[data-cache-state]"), null, "the pill does not flash before 400 ms");
  await settle(450);
  const pill = view.container.querySelector('[data-cache-state="cached"]');
  assert.ok(pill, "the pill is mounted once the load took a moment");
  assert.ok(pill.textContent.startsWith(translate("sessionCache.updating")), pill.textContent);
  await typeAndSubmit(view, "typed too early");
  assert.deepEqual(postedMessages(), [], "nothing is sent from a transcript the server has not confirmed");
  assert.equal(world.posted.some((message) => message.op === "outbox_add"), false);

  serve("s1", [user("old question"), reply("old answer"), reply("fresh", 3)]);
  held.resolve(Response.json(sessionBody("s1", world.sessions.get("s1"))));
  await settle();
  assert.equal(view.container.querySelector("[data-cache-state]")?.getAttribute("data-cache-state"), "done", "the pill confirms the transcript is up to date");
  assert.ok(within(view.container).queryByText("fresh"));
});

test("an unreachable server leaves the saved transcript under an offline pill with Retry, and the composer read-only", async () => {
  await saved("s1", [user("old question"), reply("old answer")]);
  world.loadAnswer = networkDown;
  const view = await mountChat();
  const pill = view.container.querySelector('[data-cache-state="stale"]');
  assert.ok(pill, "the pill is mounted");
  assert.ok(pill.textContent.includes(translate("sessionCache.offline", { time: "" })), pill.textContent);
  assert.equal(view.container.querySelector("[data-attachment-room]").style.height, "0px", "the pill lies over the chat and reserves no room in it");
  assert.ok(within(view.container).queryByText("old answer"), "the saved transcript stays on screen");
  assert.equal(within(view.container).queryByRole("alert"), null, "no error screen or alert");
  await typeAndSubmit(view, "while offline");
  assert.deepEqual(postedMessages(), [], "nothing is sent while the transcript is only the saved copy");

  world.loadAnswer = null;
  serve("s1", [user("old question"), reply("old answer"), reply("back online", 3)]);
  await act(async () => { fireEvent.click(within(pill).getByRole("button", { name: translate("chatWindow.retry") })); });
  await settle();
  assert.equal(view.container.querySelector("[data-cache-state]")?.getAttribute("data-cache-state"), "done", "the offline pill confirms the retry worked");
  assert.ok(within(view.container).queryByText("back online"));
});

test("a session deleted elsewhere leaves nothing of its saved copy when the retry finds it gone", async () => {
  await saved("s1", [user("old question"), reply("old answer")], undefined, { todoPhases: plan("in_progress"), subagents: [child("a")] });
  world.loadAnswer = networkDown;
  const view = await mountChat();
  assert.match(rowText(view) ?? "", /^34px 1 working · 1 of 1$/, "the saved copy's task and subagent bring the row");
  const pill = view.container.querySelector('[data-cache-state="stale"]');
  world.loadAnswer = () => Response.json({}, { status: 404 });
  await act(async () => { fireEvent.click(within(pill).getByRole("button", { name: translate("chatWindow.retry") })); });
  await settle();
  assert.equal(view.container.querySelectorAll("[data-cache-state]").length, 0);
  assert.equal(within(view.container).queryAllByText("old answer").length, 0);
  assert.equal(rowOf(view), null, "and their row with them");
});

// ---------------------------------------------------------------------------
// The work row (tasks and subagents) sits between the transcript and the input: one that arrives after the saved transcript
// pushes the chat up, so the saved copy brings it and only an answer about it takes it away.
// ---------------------------------------------------------------------------
test("the saved copy brings its work row, and it stays the same line while the server answers", async () => {
  await saved("s1", [user("q"), reply("a")], undefined, { todoPhases: plan("in_progress"), subagents: [child("done", { status: "completed", source: "history" }), child("busy")] });
  // One running subagent over a plan of one task: the pill, in a row of one height.
  const row = "34px 1 working · 1 of 1";
  const transcript = Promise.withResolvers();
  const state = Promise.withResolvers();
  const history = Promise.withResolvers();
  const roster = Promise.withResolvers();
  world.loadAnswer = () => transcript.promise;
  Object.assign(world, { stateAnswer: () => state.promise, historyAnswer: () => history.promise, rosterAnswer: () => roster.promise });
  const view = await mountChat("s1", { early: true });
  assert.equal(rowText(view), row, "with the saved transcript");
  const element = rowOf(view);

  const f = { leafId: "e2", messages: [user("q"), reply("a")], entryIds: ["e1", "e2"], todoPhases: plan("in_progress") };
  transcript.resolve(Response.json(sessionBody("s1", f)));
  await settle();
  assert.equal(rowText(view), row, "after the transcript");
  state.resolve({ running: true, state: { todoPhases: plan("in_progress") } });
  await settle();
  assert.equal(rowText(view), row, "after the state");
  history.resolve([{ id: "done", agent: "scout", status: "completed", index: 0, parentToolCallId: "call", batchSeq: 0 }]);
  await settle();
  assert.equal(rowText(view), row, "after the session file's subagents");
  roster.resolve({ subagents: [{ id: "busy", agent: "scout", status: "running", index: 1, parentToolCallId: "call" }] });
  await settle();
  assert.equal(rowText(view), row, "after omp's subagents");
  assert.equal(rowOf(view), element, "the same element throughout: nothing below it moves");
});

test("omp's answer decides which of the saved copy's running subagents still run", async () => {
  await saved("s1", [user("q"), reply("a")], undefined, { subagents: [child("busy"), child("ended"), child("lost")] });
  serve("s1", [user("q"), reply("a")]);
  Object.assign(world, {
    stateAnswer: () => ({ running: true, state: {} }),
    historyAnswer: () => [{ id: "ended", agent: "scout", status: "completed", index: 0, parentToolCallId: "call", batchSeq: 0 }],
    rosterAnswer: () => ({ subagents: [{ id: "busy", agent: "scout", status: "running", index: 0, parentToolCallId: "call" }] }),
  });
  const { result } = await mount();
  assert.deepEqual(rosterOf(result), ["busy started", "ended completed"]);
  assert.equal(result.current.activeSubagentCount, 1);
});

for (const running of [true, false]) {
  test(`subagents that ended during the saved run stay on their card until the session file answers (omp ${running ? "running" : "stopped"})`, async () => {
    await saved("s1", [user("q"), reply("a")], undefined, { subagents: [child("ended", { status: "completed" }), child("unfinished")] });
    serve("s1", [user("q"), reply("a")]);
    const history = [Promise.withResolvers(), Promise.withResolvers()];
    let asked = 0;
    Object.assign(world, { stateAnswer: () => ({ running, state: {} }), historyAnswer: () => history[asked++].promise, rosterAnswer: () => ({ subagents: [] }) });
    const { result } = await mount();
    assert.deepEqual(rosterOf(result), ["ended completed", "unfinished started"], "omp's answer alone removes nothing");
    assert.ok(result.current.subagents.every((subagent) => subagent.source === "history"), "none is shown as running");
    const file = [["ended", "completed"], ["unfinished", "started"]].map(([id, status], index) => ({ id, agent: "scout", status, index, parentToolCallId: "call", batchSeq: 0 }));
    history[0].resolve(file);
    await settle();
    history[1].resolve(file);
    await settle();
    assert.equal(asked, 2, "the file is asked again once omp has answered");
    assert.deepEqual(rosterOf(result), ["ended completed", "unfinished started"], "a child omp never finished is still the file's to list");
    assert.ok(result.current.subagents.every((subagent) => !subagent.saved));
  });
}

test("a saved copy's running subagents and tasks are gone once omp turns out to be stopped", async () => {
  await saved("s1", [user("q"), reply("a")], undefined, { todoPhases: plan("in_progress"), subagents: [child("busy")] });
  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  const { result } = await mountEarly();
  assert.deepEqual(rosterOf(result), ["busy started"]);
  assert.equal(result.current.activeSubagentCount, 0, "not counted as running before omp says so");
  serve("s1", [user("q"), reply("a")]);
  held.resolve(Response.json(sessionBody("s1", world.sessions.get("s1"))));
  await settle();
  assert.deepEqual(rosterOf(result), []);
  assert.deepEqual(result.current.todoPhases, [], "the session file has no tasks");
});

test("the cards on screen are saved beside the transcript, without what only the open card needs", async () => {
  world.sessions.set("s1", { leafId: "e2", messages: [user("q"), reply("a")], entryIds: ["e1", "e2"], todoPhases: plan("in_progress") });
  Object.assign(world, {
    stateAnswer: () => ({ running: true, state: { todoPhases: plan("completed") } }),
    historyAnswer: () => [{ id: "done", agent: "scout", status: "completed", index: 0, parentToolCallId: "call", batchSeq: 0, assignment: "long assignment", result: { exitCode: 0, output: "long output" } }],
  });
  await mount();
  const cached = await cachedView("s1");
  assert.deepEqual(cached.data.context.todoPhases, plan("completed"), "omp's tasks, not the session file's older ones");
  assert.deepEqual(cached.subagents.map(({ id, status, source }) => [id, status, source]), [["done", "completed", "history"]]);
  assert.equal(/long (assignment|output)/.test(JSON.stringify(cached.subagents)), false);
});

test("a transcript the server has answered shows no cache pill and takes input as before", async () => {
  serve("s1", [user("q"), reply("a")]);
  const view = await mountChat();
  assert.equal(view.container.querySelector("[data-cache-state]"), null);
  assert.ok(within(view.container).queryByText("a"));
  await typeAndSubmit(view, "hello");
  assert.ok(world.posted.some((message) => message.op === "outbox_add"), "the same submit is accepted once the server has answered");
});

// ---------------------------------------------------------------------------
// Review fixes: races, host keying, the saved view as a read-only display, bounded waits, writes off the hot path.
// ---------------------------------------------------------------------------
const treeEntry = (id) => ({ id, type: "message", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: user(id) });
const hang = (_sid, signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));

test("a live answer that beats the saved view's read is never replaced by it", async () => {
  await saved("s1", [user("old"), reply("old answer")]);
  const idb = globalThis.indexedDB;
  idb.hold = true; // the read of the saved view waits behind the store
  serve("s1", [user("fresh"), reply("fresh answer")]);
  const { result } = await mountEarly();
  await settle(300); // the load stops waiting for the saved view after 250 ms
  assert.deepEqual(fullReads().map((read) => [read.get("tree"), read.has("saved")]), [["slim", false]], "asked without the check of a copy it never saw");
  assert.equal(result.current.cacheState, "live");
  assert.deepEqual(texts(result.current.messages), ["fresh", "fresh answer"]);
  idb.hold = false;
  await act(async () => { idb.release(); await sleep(40); });
  assert.equal(result.current.cacheState, "live");
  assert.equal(result.current.cachedAt, null);
  assert.deepEqual(texts(result.current.messages), ["fresh", "fresh answer"], "the late read is dropped, not shown over the server's page");
});

// ---------------------------------------------------------------------------
// The saved copy's check: the server leaves out what the copy holds, the hook puts it back.
// ---------------------------------------------------------------------------
/** The query of every transcript read of `s1`, oldest first. */
const fullReads = () => world.calls.filter((call) => call.method === "GET" && call.url.startsWith("/api/sessions/s1?")).map((call) => new URL(call.url, "https://omp.test").searchParams);
/** An answer that left the first `savedCount` rows and the tree to the sent copy. */
const completedBy = (savedCount, ids = [], messages = []) => Response.json({
  ...sessionBody("s1", { leafId: ids.at(-1) ?? `e${savedCount}`, messages, entryIds: ids }), savedCount, savedTree: true,
});

test("an unchanged session is completed from the saved copy in one read, and the rows on screen stay the same objects", async () => {
  await saved("s1", [user("q"), reply("a")]);
  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  const { result } = await mountEarly();
  const painted = result.current.messages;
  assert.equal(result.current.cacheState, "cached");
  const [read] = fullReads();
  assert.match(read.get("saved"), /^2\.[0-9a-f]{64}\.[0-9a-f]{64}$/);
  assert.equal(read.get("tree"), "slim");

  await act(async () => { held.resolve(completedBy(2)); await sleep(60); });
  assert.equal(result.current.cacheState, "live");
  assert.deepEqual(result.current.entryIds, ["e1", "e2"]);
  assert.equal(result.current.messages[0], painted[0]);
  assert.equal(result.current.messages[1], painted[1]);
  assert.equal(fullReads().length, 1);
});

test("a grown session appends what the server sent to the saved copy", async () => {
  await saved("s1", [user("q"), reply("a")]);
  world.loadAnswer = () => completedBy(2, ["e3", "e4"], [user("later"), reply("answer")]);
  const { result } = await mount();
  assert.equal(result.current.cacheState, "live");
  assert.deepEqual(texts(result.current.messages), ["q", "a", "later", "answer"]);
  assert.deepEqual(result.current.entryIds, ["e1", "e2", "e3", "e4"]);
  assert.equal(fullReads().length, 1);
});

test("an answer that does not fit the saved copy is read again whole", async () => {
  await saved("s1", [user("q"), reply("a")]);
  serve("s1", [user("edited"), reply("new answer")]);
  let reads = 0;
  world.loadAnswer = () => reads++ === 0 ? completedBy(1) : Response.json(sessionBody("s1", world.sessions.get("s1")));
  const { result } = await mount();
  assert.equal(result.current.cacheState, "live");
  assert.deepEqual(texts(result.current.messages), ["edited", "new answer"]);
  assert.deepEqual(fullReads().map((read) => [read.get("tree"), read.has("saved")]), [["slim", true], ["slim", false]]);
});

test("reads after the first carry the slim tree and no check", async () => {
  await saved("s1", [user("q"), reply("a")]);
  serve("s1", [user("q"), reply("a")]);
  const { result } = await mount();
  assert.equal(result.current.cacheState, "live");
  await act(async () => { await result.current.handleHandoff(); await sleep(60); });
  const later = fullReads().slice(1);
  assert.ok(later.some((read) => read.get("meta") !== "1"), "a whole read without a loading screen happened");
  assert.deepEqual(later.map((read) => [read.get("tree"), read.has("saved")]), later.map(() => ["slim", false]));
});

test("a locked answer to a read with a check leaves the saved view and asks once", async () => {
  await saved("s1", [user("q"), reply("a")]);
  world.loadAnswer = () => Response.json({ error: "Locked", code: "session_locked" }, { status: 423 });
  const { result } = await mount();
  assert.equal(result.current.error, null);
  assert.equal(fullReads().length, 1);
  assert.equal(fullReads()[0].has("saved"), true);
});

const hostDown = () => Response.json({ error: "Build box is offline", code: "host_offline", hostOffline: true, delivery: "refused" }, { status: 503 });
/** A frame of the `hosts` channel the hook opened. */
async function hostFrame(status, host = "h1") {
  const { id } = world.posted.findLast((message) => message.op === "open" && message.channel.kind === "hosts");
  await act(async () => {
    world.port.onmessage({ data: { id, type: "message", data: JSON.stringify({ hosts: [{ id: host, label: "Build box", status }] }) } });
    await sleep(60);
  });
}

test("an offline host's saved chat stays read-only and turns live once the host is back", async () => {
  await saved("s1", [user("q"), reply("a")], "h1");
  world.loadAnswer = hostDown;
  const { result } = await mount("s1", { hostId: "h1" });
  assert.equal(result.current.cacheState, "stale");
  assert.equal(result.current.error, null);
  assert.deepEqual(texts(result.current.messages), ["q", "a"]);
  assert.equal(fullReads()[0].has("saved"), true);

  await hostFrame("online");
  assert.equal(fullReads().length, 2, "a host already up at the first sight of it is asked once more");
  await hostFrame("online");
  assert.equal(fullReads().length, 2, "up and still failing: no loop");
  await hostFrame("offline");
  assert.equal(fullReads().length, 2);
  world.loadAnswer = null;
  serve("s1", [user("q"), reply("a"), reply("back", 3)]);
  await hostFrame("online");
  assert.equal(result.current.cacheState, "live");
  assert.deepEqual(texts(result.current.messages), ["q", "a", "back"]);
});

test("an offline host's chat without a saved copy says so once, and Retry opens it later", async () => {
  world.loadAnswer = hostDown;
  const { result } = await mount("s1", { hostId: "h1" });
  await settle(300);
  assert.match(result.current.error, /Build box is offline/);
  assert.equal(result.current.loading, false);
  assert.equal(fullReads().length, 1, "a failed read is not repeated by itself");

  world.loadAnswer = null;
  serve("s1", [user("q"), reply("a")]);
  await act(async () => { result.current.retrySession(); await sleep(60); });
  assert.equal(result.current.error, null);
  assert.deepEqual(texts(result.current.messages), ["q", "a"]);
});

test("this machine's chat without a saved copy opens by itself once the daemon is back", async () => {
  world.loadAnswer = hostDown;
  const { result } = await mount();
  assert.match(result.current.error, /offline/);
  await hostFrame("offline", "local");
  const answer = Promise.withResolvers();
  world.loadAnswer = () => answer.promise;
  await hostFrame("online", "local");
  assert.equal(result.current.loading, false, "nobody asked: the error stays until there is an answer");
  assert.match(result.current.error, /offline/);
  serve("s1", [user("q"), reply("a")]);
  world.loadAnswer = null;
  await act(async () => { answer.resolve(await fetch("/api/sessions/s1?deferBodies=1")); await sleep(60); });
  assert.equal(result.current.error, null);
  assert.deepEqual(texts(result.current.messages), ["q", "a"]);
});

test("a load overtaken while it waits for the saved view sends nothing", async () => {
  await saved("s1", [user("old"), reply("old answer")]);
  const idb = globalThis.indexedDB;
  idb.hold = true;
  serve("s1", [user("fresh"), reply("fresh answer")]);
  const { result } = await mountEarly();
  assert.equal(fullReads().length, 0, "the read waits for the saved view");
  await act(async () => { result.current.retrySession(); await sleep(330); });
  assert.equal(fullReads().length, 1, "only the retry reads");
  idb.hold = false;
  await act(async () => { idb.release(); await sleep(40); });
});

test("a saved view is keyed by host: the same session id on another host does not borrow it", async () => {
  await saved("s1", [user("local question"), reply("local answer")]);
  await saved("s1", [user("box question"), reply("box answer")], "h1");
  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  const box = await mountEarly("s1", { hostId: "h1" });
  assert.deepEqual(texts(box.result.current.messages), ["box question", "box answer"], "h1 reads its own entry");
  box.unmount();
  const other = await mountEarly("s1", { hostId: "h2" });
  assert.equal(other.result.current.cacheState, "live", "h2 has no entry and shows the loading screen");
  assert.equal(other.result.current.loading, true);
  assert.deepEqual(other.result.current.messages, []);
  other.unmount();
  const local = await mountEarly("s1");
  assert.deepEqual(texts(local.result.current.messages), ["local question", "local answer"], "this machine reads its own entry");
  held.resolve(Response.json({}, { status: 404 }));
  await settle();
});

test("a saved view's tree never reaches the branch navigator, a branch picked meanwhile cannot disturb the first load, and the live tree is what gets saved", async () => {
  const cachedTree = [{ entry: treeEntry("e1"), children: [] }];
  await putCachedContext({ sessionId: "s1", data: { ...viewOf("s1", [user("q"), reply("a")]), tree: cachedTree } });
  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  const published = [];
  let pick = null;
  const { result } = await mountEarly("s1", { onBranchDataChange: (tree, _leaf, handler) => { published.push(tree); pick = handler; } });
  assert.equal(result.current.cacheState, "cached");
  assert.ok(published.length > 0 && published.every((tree) => tree.length === 0), "the navigator gets an empty tree, not the saved one");

  const before = world.calls.length;
  await act(async () => { await pick("e1"); });
  assert.equal(world.calls.slice(before).some((call) => /\/context/.test(call.url)), false, "no branch is requested from a server that has not answered");
  assert.equal(result.current.cacheState, "cached");
  assert.equal(result.current.activeLeafId, "e2", "the view did not move");

  serve("s1", [user("q"), reply("a"), user("later"), reply("answer")]);
  const liveTree = [{ entry: treeEntry("e1"), children: [{ entry: treeEntry("e2"), children: [] }] }];
  held.resolve(Response.json({ ...sessionBody("s1", world.sessions.get("s1")), tree: liveTree }));
  await settle();
  assert.equal(result.current.cacheState, "live", "the first load was not dropped by the pick");
  assert.deepEqual(texts(result.current.messages), ["q", "a", "later", "answer"]);
  assert.equal(published.at(-1)[0].children.length, 1, "the live tree is published once the server has answered");
  assert.deepEqual((await cachedView("s1")).data.tree, liveTree, "the cache holds the live tree, never the saved one under live messages");
});

test("a load that never answers leaves the saved view read-only (stale) with Retry, and a retry is bounded too", async () => {
  await saved("s1", [user("q"), reply("a")]);
  world.loadAnswer = hang;
  const { result } = await mountEarly("s1", { cachedLoadTimeoutMs: 150 });
  assert.equal(result.current.cacheState, "cached");
  await settle(260);
  assert.equal(result.current.cacheState, "stale");
  assert.equal(result.current.error, null);
  assert.deepEqual(texts(result.current.messages), ["q", "a"]);

  await act(async () => { result.current.retrySession(); });
  assert.equal(result.current.cacheState, "cached");
  await settle(260);
  assert.equal(result.current.cacheState, "stale", "the retry gave up as well");

  world.loadAnswer = null;
  serve("s1", [user("q"), reply("a"), reply("back", 3)]);
  await act(async () => { result.current.retrySession(); });
  await settle();
  assert.equal(result.current.cacheState, "live");
  assert.deepEqual(texts(result.current.messages), ["q", "a", "back"]);
});

test("without a saved view a slow load is never cut short", async () => {
  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  const { result } = await mountEarly("s1", { cachedLoadTimeoutMs: 80 });
  await settle(240);
  assert.equal(result.current.loading, true);
  assert.equal(result.current.error, null);
  serve("s1", [user("q"), reply("a")]);
  held.resolve(Response.json(sessionBody("s1", world.sessions.get("s1"))));
  await settle();
  assert.deepEqual(texts(result.current.messages), ["q", "a"]);
});

test("a saved view is read-only: edit, fork and model changes do nothing until the server has answered", async () => {
  await saved("s1", [user("q"), reply("a")]);
  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  const { result } = await mountEarly();
  assert.equal(result.current.cacheState, "cached");
  // A command goes through the worker's socket or, without one, a POST to the agent route.
  const commands = () => world.posted.filter((message) => message.op === "cmd").length + world.calls.filter((call) => call.method === "POST" && /\/api\/agent\//.test(call.url)).length;
  const writes = () => world.calls.filter((call) => call.method !== "GET").length;
  const [commandsBefore, writesBefore] = [commands(), writes()];
  await act(async () => {
    assert.equal(await result.current.handleEdit("e1", "changed"), false);
    await result.current.handleFork("e2", false);
    await result.current.handleModelChange("provider", "model");
  });
  assert.equal(commands(), commandsBefore, "no command reaches a session the page has not heard from");
  assert.equal(writes(), writesBefore);

  serve("s1", [user("q"), reply("a")]);
  held.resolve(Response.json(sessionBody("s1", world.sessions.get("s1"))));
  await settle();
  await act(async () => { await result.current.handleFork("e2", false); });
  assert.ok(commands() > commandsBefore, "the same fork goes out once the server has answered");
});

test("an oversized view paints trimmed from the cache, stays read-only, and the server's full answer replaces it", async () => {
  const MIB = 1024 * 1024;
  const huge = "o".repeat(5 * MIB);
  const full = [user("old question"), reply(huge), user("new question", 3), reply("new answer", 4)];
  serve("s1", full);
  const first = await mount();
  assert.deepEqual(texts(first.result.current.messages).map((text) => text.length > 100 ? "huge" : text), ["old question", "huge", "new question", "new answer"]);
  const stored = await cachedView("s1");
  assert.equal(stored?.partial, true, "the stored view is the trimmed tip");
  assert.deepEqual(texts(stored.data.context.messages), ["new question", "new answer"]);
  assert.deepEqual(stored.data.context.entryIds, ["e3", "e4"], "the newest whole turn is kept whole");
  first.unmount();
  world.calls.length = 0;
  catchUpCalls.seed = 0;
  catchUpCalls.history = 0;
  catchUpCalls.seededEntryIds.length = 0;

  const held = Promise.withResolvers();
  world.loadAnswer = () => held.promise;
  const { result } = await mountEarly("s1");
  assert.equal(result.current.cacheState, "cached");
  assert.deepEqual(texts(result.current.messages), ["new question", "new answer"], "the trimmed tip paints before the network answers");
  assert.deepEqual(result.current.entryIds, ["e3", "e4"]);
  assert.equal(result.current.loading, false);
  assert.equal(catchUpCalls.seed, 0, "the partial cache is never seeded into catch-up");
  assert.equal(world.calls.some((call) => call.url.includes("/context") && call.url.includes("cursor=")), false, "the partial view is never a sync cursor");

  // Read-only while it is only the saved partial view.
  await act(async () => { await result.current.handleFork("e4", false); });
  assert.equal(world.calls.some((call) => call.method === "POST" && /\/api\/agent\//.test(call.url)), false);

  held.resolve(Response.json(sessionBody("s1", world.sessions.get("s1"))));
  await settle();
  assert.equal(result.current.cacheState, "live");
  assert.deepEqual(texts(result.current.messages).map((text) => text.length > 100 ? "huge" : text), ["old question", "huge", "new question", "new answer"], "the server's full answer replaces the partial paint");
  assert.deepEqual(result.current.entryIds, ["e1", "e2", "e3", "e4"], "the newest turns keep their place at the end");
  assert.ok(catchUpCalls.seededEntryIds.some((ids) => ids.join(",") === "e1,e2,e3,e4"), "only the server's full context seeds catch-up");
  assert.equal(catchUpCalls.seededEntryIds.some((ids) => ids.join(",") === "e3,e4"), false);
});

test("a live answer is saved off the hot path: not while a burst may continue, at once when the page is hidden", async () => {
  serve("s1", [user("q"), reply("a")]);
  await mount();
  assert.equal(await getCachedContext("s1"), null, "nothing is measured or serialized per commit");
  await act(async () => { window.dispatchEvent(new window.Event("pagehide")); await sleep(60); });
  assert.ok(await getCachedContext("s1"), "leaving the page writes what was waiting");
});
