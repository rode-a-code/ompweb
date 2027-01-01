import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react/pure.js");

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const { PromptTimeline } = await import("./PromptTimeline.tsx");

afterEach(cleanup);

const wait = (ms) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

const prompt = (index, extra = {}) => ({
  key: `p${index}`,
  text: `prompt number ${index}`,
  at: Date.now() - index * 1000,
  images: false,
  queued: false,
  loaded: true,
  ...extra,
});

const FRUIT = ["apple pie", "banana split", "cherry tart", "apple cider", "plum jam"].map((text, index) => prompt(index, { text }));

function mount(prompts, props = {}) {
  const picked = [];
  const scroller = { current: document.body.appendChild(document.createElement("div")) };
  const view = render(React.createElement(PromptTimeline, {
    prompts,
    activeKey: prompts.at(-1)?.key ?? null,
    pendingKey: null,
    touch: false,
    scroller,
    onPick: (item) => picked.push(item.key),
    ...props,
  }));
  return { ...view, picked, scroller: scroller.current };
}

const bars = () => [...screen.getByRole("toolbar", { name: "Your prompts" }).querySelectorAll("button")];
const rows = () => screen.queryAllByRole("option");
const selectedText = () => rows().find((row) => row.getAttribute("aria-selected") === "true")?.querySelector(".prompt-timeline-text").textContent;
const search = () => screen.getByRole("combobox");
const count = () => screen.getByRole("status").textContent;

function openByKeyboard() {
  const stop = bars().find((bar) => bar.tabIndex === 0);
  act(() => stop.focus());
  fireEvent.keyDown(stop, { key: "ArrowDown", altKey: true });
  return stop;
}

test("no prompts render nothing, with either pointer", () => {
  assert.equal(mount([]).container.innerHTML, "");
  assert.equal(mount([], { touch: true }).container.innerHTML, "");
});

test("the rail samples 20 bars and keeps the first, last, current and pending prompt", () => {
  const prompts = Array.from({ length: 50 }, (_, index) => prompt(index));
  mount(prompts, { activeKey: "p21", pendingKey: "p33" });
  const labels = bars().map((bar) => bar.getAttribute("aria-label"));
  assert.equal(labels.length, 20);
  assert.equal(labels[0], "Prompt 1 of 50: prompt number 0");
  assert.equal(labels.at(-1), "Prompt 50 of 50: prompt number 49");
  assert.equal(screen.getByRole("button", { name: "Prompt 22 of 50: prompt number 21" }).getAttribute("aria-current"), "true");
  assert.equal(screen.getByRole("button", { name: "Prompt 34 of 50: prompt number 33" }).getAttribute("aria-busy"), "true");
});

test("a click on a bar jumps without opening the panel", () => {
  const view = mount(FRUIT);
  fireEvent.click(bars()[1]);
  assert.deepEqual(view.picked, ["p1"]);
  assert.equal(screen.queryByRole("dialog"), null);
});

test("the rail has one tab stop that arrows, Home and End move", () => {
  mount(FRUIT, { activeKey: "p2" });
  const stops = () => bars().flatMap((bar, index) => (bar.tabIndex === 0 ? [index] : []));
  assert.deepEqual(stops(), [2]);
  act(() => bars()[2].focus());
  for (const [key, index] of [["ArrowDown", 3], ["End", 4], ["ArrowDown", 4], ["Home", 0], ["ArrowUp", 0]]) {
    fireEvent.keyDown(document.activeElement, { key });
    assert.equal(document.activeElement, bars()[index], key);
    assert.deepEqual(stops(), [index], key);
  }
});

test("Alt+ArrowDown searches: the count and highlight follow the query, Escape clears and then closes", () => {
  mount(FRUIT, { activeKey: "p0" });
  const opener = openByKeyboard();
  assert.equal(document.activeElement, search());
  assert.equal(count(), "5 prompts");

  fireEvent.change(search(), { target: { value: "APPLE" } });
  assert.equal(count(), "2 of 5");
  assert.deepEqual(rows().map((row) => row.querySelector("mark").textContent), ["apple", "apple"]);

  fireEvent.change(search(), { target: { value: "kiwi" } });
  assert.equal(rows().length, 0);
  assert.ok(screen.getByText("No prompts match"));

  fireEvent.keyDown(search(), { key: "Escape" });
  assert.equal(search().value, "");
  assert.equal(count(), "5 prompts");

  fireEvent.keyDown(search(), { key: "Escape" });
  assert.equal(screen.queryByRole("dialog"), null);
  assert.equal(document.activeElement, opener);
});

test("arrows and the previous/next buttons move through the matches; Enter jumps and closes", () => {
  const view = mount(FRUIT, { activeKey: "p0" });
  openByKeyboard();
  fireEvent.change(search(), { target: { value: "apple" } });
  assert.equal(selectedText(), "apple pie");
  fireEvent.keyDown(search(), { key: "ArrowDown" });
  assert.equal(selectedText(), "apple cider");
  fireEvent.click(screen.getByRole("button", { name: "Previous prompt" }));
  assert.equal(selectedText(), "apple pie");
  assert.equal(screen.getByRole("button", { name: "Previous prompt" }).disabled, true);
  fireEvent.click(screen.getByRole("button", { name: "Next prompt" }));
  fireEvent.keyDown(search(), { key: "Enter" });
  assert.deepEqual(view.picked, ["p3"]);
  assert.equal(screen.queryByRole("dialog"), null);
});

test("resting on a bar opens the panel on that prompt, and leaving closes it unless a search is typed", async () => {
  mount(FRUIT);
  fireEvent.pointerEnter(bars()[1], { pointerType: "mouse" });
  assert.equal(screen.queryByRole("dialog"), null);
  await wait(420);
  assert.equal(selectedText(), "banana split");
  fireEvent.pointerEnter(bars()[2], { pointerType: "mouse" });
  assert.equal(selectedText(), "cherry tart");

  fireEvent.pointerLeave(bars()[2], { pointerType: "mouse" });
  await wait(260);
  assert.equal(screen.queryByRole("dialog"), null);

  fireEvent.pointerEnter(bars()[1], { pointerType: "mouse" });
  await wait(420);
  fireEvent.change(search(), { target: { value: "pie" } });
  fireEvent.pointerLeave(bars()[1], { pointerType: "mouse" });
  await wait(260);
  assert.ok(screen.getByRole("dialog"));
  fireEvent.pointerDown(document.body);
  assert.equal(screen.queryByRole("dialog"), null);
});

test("the wheel over the rail opens the list and is kept from the page", () => {
  mount(FRUIT);
  assert.equal(fireEvent.wheel(bars()[0], { deltaY: 100 }), false);
  assert.ok(screen.getByRole("dialog"));
});

test("rows label queued and image-only prompts, mark the current and pending one, and pick on click", () => {
  const view = mount([
    prompt(0, { loaded: false }),
    prompt(1, { text: "", images: true }),
    prompt(2, { queued: true, loaded: false }),
  ], { activeKey: "p0", pendingKey: "p1" });
  openByKeyboard();
  const [first, image, queued] = rows();
  assert.equal(first.getAttribute("aria-current"), "true");
  assert.equal(image.getAttribute("aria-busy"), "true");
  assert.equal(image.querySelector(".prompt-timeline-text").textContent, "Image");
  assert.match(queued.querySelector(".prompt-timeline-meta").textContent, /Queued/);
  fireEvent.click(first);
  assert.deepEqual(view.picked, ["p0"]);
});

test("2000 prompts put only a window of rows in the DOM, at the current prompt", () => {
  const prompts = Array.from({ length: 2000 }, (_, index) => prompt(index));
  mount(prompts, { activeKey: "p1500" });
  openByKeyboard();
  assert.ok(rows().length < 40, `${rows().length} rows`);
  assert.equal(selectedText(), "prompt number 1500");
  assert.equal(count(), "2000 prompts");

  const list = screen.getByRole("listbox");
  list.scrollTop = 0;
  fireEvent.scroll(list);
  assert.equal(rows()[0].getAttribute("aria-posinset"), "1");
  assert.ok(rows().length < 40, `${rows().length} rows`);
});

test("touch: the count handle shows when the reader scrolls, not when the chat follows, and fades after", async () => {
  const view = mount(FRUIT, { touch: true });
  const handle = screen.getByRole("button", { name: "Show your prompts (5)" });
  fireEvent.scroll(view.scroller);
  assert.equal(handle.hasAttribute("data-shown"), false);
  fireEvent.touchMove(view.scroller);
  fireEvent.scroll(view.scroller);
  assert.equal(handle.hasAttribute("data-shown"), true);
  await wait(2600);
  assert.equal(handle.hasAttribute("data-shown"), false);
});

test("touch: the handle opens the panel without raising the keyboard; a tap outside closes it", () => {
  const view = mount(FRUIT, { touch: true });
  assert.equal(screen.queryByRole("toolbar"), null);
  fireEvent.click(screen.getByRole("button", { name: "Show your prompts (5)" }));
  assert.equal(document.activeElement, screen.getByRole("dialog"));
  assert.equal(rows().length, 5);

  fireEvent.click(document.querySelector(".prompt-timeline-backdrop"));
  assert.equal(screen.queryByRole("dialog"), null);

  fireEvent.click(screen.getByRole("button", { name: "Show your prompts (5)" }));
  fireEvent.click(rows()[2]);
  assert.deepEqual(view.picked, ["p2"]);
  assert.equal(screen.queryByRole("dialog"), null);
});

test("touch: the panel stays inside what a soft keyboard leaves of a 360x640 screen", () => {
  const listeners = {};
  const visual = {
    offsetLeft: 0, offsetTop: 0, width: 360, height: 640,
    addEventListener: (type, listener) => { listeners[type] = listener; },
    removeEventListener() {},
  };
  Object.defineProperty(window, "visualViewport", { configurable: true, value: visual });
  try {
    mount(Array.from({ length: 100 }, (_, index) => prompt(index)), { touch: true });
    fireEvent.click(screen.getByRole("button", { name: "Show your prompts (100)" }));
    const box = () => {
      const { left, top, width, height } = document.querySelector(".prompt-timeline-sheet").style;
      return [left, top, width, height].map(Number.parseFloat);
    };
    for (const height of [640, 300]) {
      visual.height = height;
      act(() => listeners.resize());
      const [left, top, width, panelHeight] = box();
      assert.ok(left >= 0 && left + width <= 360, `x ${left}+${width}`);
      assert.ok(top >= 0 && top + panelHeight <= height, `y ${top}+${panelHeight} of ${height}`);
    }
  } finally {
    delete window.visualViewport;
  }
});
