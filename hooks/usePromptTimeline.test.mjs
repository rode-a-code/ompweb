import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
const { act, cleanup, renderHook } = await import("@testing-library/react/pure.js");
const { usePromptTimeline } = await import("./usePromptTimeline.ts");

const originalFetch = globalThis.fetch;
let fetchCalls = [];
let nextPrompts = [];

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  fetchCalls = [];
  nextPrompts = [];
});

function installFetch() {
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ prompts: nextPrompts }) };
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function flush() {
  await act(async () => {
    await wait(5);
  });
}

function fakeScroller({ scrollTop = 0, scrollHeight = 1000, clientHeight = 500 } = {}) {
  const listeners = new Map();
  const rows = [];
  const held = [];
  let top = scrollTop;
  const el = {
    scrollHeight,
    clientHeight,
    scrolled: [],
    rows,
    held,
    get scrollTop() {
      return top;
    },
    set scrollTop(value) {
      top = value;
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    emit(type, event = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
    },
    getBoundingClientRect() {
      return { top: 0, bottom: clientHeight, left: 0, right: 400, width: 400, height: clientHeight };
    },
    querySelectorAll(selector) {
      if (selector === "[data-message-index]") return rows;
      if (selector === "[data-held-id]") return held;
      return [];
    },
    querySelector(selector) {
      const row = /^\[data-message-index="(\d+)"\]$/.exec(selector);
      if (row) return rows.find((candidate) => candidate.dataset.messageIndex === row[1]) ?? null;
      const bubble = /^\[data-held-id="(.*)"\]$/.exec(selector);
      if (bubble) return held.find((candidate) => candidate.dataset.heldId === bubble[1]) ?? null;
      return null;
    },
    scrollTo(options) {
      el.scrolled.push(options);
      if (typeof options.top === "number") top = options.top;
    },
    addRow(messageIndex, topPx, bottomPx, { animate } = {}) {
      const row = {
        dataset: { messageIndex: String(messageIndex) },
        top: topPx,
        bottom: bottomPx,
        animate,
        getBoundingClientRect() {
          return { top: row.top, bottom: row.bottom, left: 0, right: 400, width: 400, height: row.bottom - row.top };
        },
      };
      rows.push(row);
      return row;
    },
    addHeld(id, topPx, bottomPx) {
      const row = {
        dataset: { heldId: id },
        getBoundingClientRect() {
          return { top: topPx, bottom: bottomPx, left: 0, right: 400, width: 400, height: bottomPx - topPx };
        },
      };
      held.push(row);
      return row;
    },
  };
  el.current = el;
  return el;
}

function baseProps(scroller, overrides = {}) {
  return {
    sessionId: "s1",
    viewLeafId: null,
    messages: [],
    entryIds: [],
    heldMessages: [],
    hasCompaction: false,
    showPreCompactionHistory: false,
    historyState: null,
    ready: true,
    subagentView: false,
    scroller,
    revealMessage: () => true,
    holdScroll: () => {},
    loadEarlierHistory: () => true,
    reducedMotion: true,
    ...overrides,
  };
}

test("fetches the branch's prompt rows, merges isolated prompts and queued entries, and skips refetch on pure appends", async () => {
  installFetch();
  const scroller = fakeScroller({ scrollHeight: 100, clientHeight: 100 });
  nextPrompts = [{ entryId: "u1", timestamp: 1000, preview: "first", hasImages: false }];
  const held = [{ id: "h1", message: "queued now", createdAt: 5000, state: "held", local: true }];
  const view = renderHook((props) => usePromptTimeline(props), {
    initialProps: baseProps(scroller, {
      messages: [{ role: "user", content: "first", timestamp: 1000 }],
      entryIds: ["u1"],
      heldMessages: held,
    }),
  });
  await flush();
  assert.equal(fetchCalls.length, 1);
  assert.match(fetchCalls[0], /\/api\/sessions\/s1\/context\?prompts=1$/);
  assert.deepEqual(view.result.current.prompts.map((prompt) => [prompt.key, prompt.loaded, prompt.queued]), [["u1", true, false], ["h1", false, true]]);
  assert.equal(view.result.current.activeKey, "h1", "at the bottom the last prompt (queued) is current");
  assert.equal(view.result.current.touch, false);

  await act(async () => {
    view.rerender(baseProps(scroller, { viewLeafId: "leaf-x" }));
  });
  await flush();
  assert.equal(fetchCalls.length, 2);
  assert.match(fetchCalls[1], /prompts=1&leafId=leaf-x$/);
  assert.equal(view.result.current.prompts.some((prompt) => prompt.queued), false, "queued outbox rows belong to the live tip only");

  const beforeAppend = fetchCalls.length;
  await act(async () => {
    view.rerender(baseProps(scroller, {
      viewLeafId: "leaf-x",
      messages: [{ role: "user", content: "first", timestamp: 1000 }, { role: "assistant", content: [{ type: "text", text: "reply" }] }],
      entryIds: ["u1", "a1"],
    }));
  });
  await flush();
  assert.equal(fetchCalls.length, beforeAppend, "a pure append merges from the loaded messages");
});

test("picking a loaded prompt waits for revealMessage, holds scroll, scrolls to the row and clears pending", async () => {
  installFetch();
  const scroller = fakeScroller();
  const row = scroller.addRow(0, 40, 80);
  nextPrompts = [{ entryId: "u1", timestamp: 1, preview: "hello", hasImages: false }];
  let revealCalls = [];
  let holds = 0;
  const reveal = (ready) => (index) => {
    revealCalls.push(index);
    return ready;
  };
  const props = baseProps(scroller, {
    sessionId: "s2",
    messages: [{ role: "user", content: "hello", timestamp: 1 }],
    entryIds: ["u1"],
    revealMessage: reveal(false),
    holdScroll: () => {
      holds += 1;
    },
  });
  const view = renderHook((next) => usePromptTimeline(next), { initialProps: props });
  await flush();
  const prompt = view.result.current.prompts[0];
  assert.equal(prompt.loaded, true);
  await act(async () => {
    view.result.current.onPick(prompt);
  });
  assert.deepEqual(revealCalls, [0]);
  assert.equal(scroller.scrolled.length, 0, "not scrolled until the row is rendered");
  assert.equal(view.result.current.pendingKey, "u1");
  assert.equal(view.result.current.activeKey, "u1");

  await act(async () => {
    view.rerender({ ...props, revealMessage: reveal(true) });
  });
  assert.equal(scroller.scrolled.length, 1);
  assert.deepEqual(scroller.scrolled[0], { top: 24, behavior: "instant" }, "row top 40 minus the 16px jump offset");
  assert.equal(holds, 1);
  assert.equal(view.result.current.pendingKey, "u1", "pulses until the jump settles");
  row.top = 116;
  row.bottom = 156;
  await act(async () => {
    await wait(320);
  });
  assert.equal(scroller.scrolled[1]?.top, 124, "rows drawn above it moved it by 100px: aligned again");
  assert.equal(view.result.current.pendingKey, null);
});

test("picking an earlier-history prompt loads the full history first, then jumps once it is loaded", async () => {
  installFetch();
  const scroller = fakeScroller();
  scroller.addRow(0, 50, 90);
  nextPrompts = [{ entryId: "u1", timestamp: 1000, preview: "first", hasImages: false }];
  let loadCalls = 0;
  const revealCalls = [];
  const props = baseProps(scroller, {
    sessionId: "s3",
    hasCompaction: true,
    messages: [{ role: "assistant", content: [] }],
    entryIds: ["a1"],
    revealMessage: (index) => {
      revealCalls.push(index);
      return true;
    },
    loadEarlierHistory: () => {
      loadCalls += 1;
      return true;
    },
  });
  const view = renderHook((next) => usePromptTimeline(next), { initialProps: props });
  await flush();
  assert.deepEqual(view.result.current.prompts.map((prompt) => [prompt.key, prompt.loaded]), [["u1", false]]);
  await act(async () => {
    view.result.current.onPick(view.result.current.prompts[0]);
  });
  assert.equal(loadCalls, 1);
  assert.equal(view.result.current.pendingKey, "u1");
  assert.equal(scroller.scrolled.length, 0);

  await act(async () => {
    view.rerender({
      ...props,
      showPreCompactionHistory: true,
      messages: [{ role: "user", content: "first", timestamp: 1000 }, { role: "assistant", content: [] }],
      entryIds: ["u1", "a1"],
    });
  });
  assert.ok(revealCalls.includes(0));
  assert.equal(scroller.scrolled.length, 1);
  await act(async () => {
    await wait(320);
  });
  assert.equal(view.result.current.pendingKey, null);
});

test("picking a queued prompt scrolls to its held bubble without revealing a message", async () => {
  installFetch();
  const scroller = fakeScroller();
  scroller.addHeld("h1", 300, 360);
  nextPrompts = [];
  let reveals = 0;
  const view = renderHook((props) => usePromptTimeline(props), {
    initialProps: baseProps(scroller, {
      sessionId: "s4",
      heldMessages: [{ id: "h1", message: "queued now", createdAt: 5000, state: "held", local: true }],
      revealMessage: () => {
        reveals += 1;
        return true;
      },
    }),
  });
  await flush();
  assert.equal(view.result.current.prompts.length, 1);
  const queued = view.result.current.prompts[0];
  assert.equal(queued.queued, true);
  await act(async () => {
    view.result.current.onPick(queued);
  });
  assert.equal(reveals, 0);
  assert.equal(scroller.scrolled.length, 1);
  assert.equal(scroller.scrolled[0].top, 80, "centres the 60px bubble in the 500px scroller");
  assert.equal(view.result.current.activeKey, "h1");
});

test("the current prompt is the one whose answer is at the top of the view, updated after scrolling stops", async () => {
  installFetch();
  const scroller = fakeScroller({ scrollTop: 0, scrollHeight: 2000, clientHeight: 500 });
  scroller.addRow(0, -400, -360);
  scroller.addRow(1, -350, 30);
  const second = scroller.addRow(2, 40, 80);
  scroller.addRow(4, 300, 340);
  const messages = [
    { role: "user", content: "first", timestamp: 1 }, { role: "assistant", content: [] },
    { role: "user", content: "second", timestamp: 2 }, { role: "assistant", content: [] },
    { role: "user", content: "third", timestamp: 3 }, { role: "assistant", content: [] },
  ];
  const view = renderHook((props) => usePromptTimeline(props), {
    initialProps: baseProps(scroller, { sessionId: "s5", messages, entryIds: ["u1", "a1", "u2", "a2", "u3", "a3"] }),
  });
  await flush();
  assert.equal(view.result.current.activeKey, "u1", "the answer to the first prompt is still being read");

  second.top = 16;
  second.bottom = 56;
  await act(async () => {
    scroller.emit("scroll");
    await wait(180);
  });
  assert.equal(view.result.current.activeKey, "u2", "updates once the 120 ms idle read runs");
});
