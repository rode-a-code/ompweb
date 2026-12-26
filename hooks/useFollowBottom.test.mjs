import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test, { afterEach } from "node:test";
const { act, cleanup, fireEvent, renderHook } = await import("@testing-library/react/pure.js");

const { useFollowBottom } = await import("./useFollowBottom.ts");

afterEach(() => {
  cleanup();
  document.body.textContent = "";
});

/** A 500 px chat scroller whose content is `height` px tall, clamped as a browser clamps it, and a way to change it. */
function chat(height) {
  let observed;
  globalThis.ResizeObserver = class {
    constructor(callback) { observed = callback; }
    observe() {}
    disconnect() {}
  };
  const element = document.body.appendChild(document.createElement("div"));
  const toggle = element.appendChild(document.createElement("button"));
  toggle.setAttribute("aria-expanded", "false");
  let content = height;
  let top = 0;
  const clamp = (value) => Math.max(0, Math.min(value, content - 500));
  Object.defineProperties(element, {
    scrollTop: { get: () => clamp(top), set: (value) => { top = clamp(value); }, configurable: true },
    scrollHeight: { get: () => Math.max(content, 500), configurable: true },
    clientHeight: { value: 500, configurable: true },
  });
  const ref = { current: element };
  const hook = renderHook(() => useFollowBottom(ref, "s"));
  return {
    element, toggle, hook,
    resize(next) { content = next; top = clamp(top); act(() => observed()); },
    get following() { return hook.result.current.following; },
  };
}

test("closing what was opened brings a reader at the end back to following", () => {
  const view = chat(2000);
  act(() => { fireEvent.click(view.toggle); });
  view.toggle.setAttribute("aria-expanded", "true");
  view.resize(2300);
  assert.equal(view.following, false, "the reader is in what they opened");
  act(() => { fireEvent.click(view.toggle); });
  view.resize(2000);
  assert.equal(view.following, true);
  view.resize(2400);
  assert.equal(view.element.scrollTop, 1900, "new output is followed again");
});

test("an upward wheel that cannot scroll changes nothing", () => {
  const short = chat(300);
  act(() => { fireEvent.wheel(short.element, { deltaY: -100 }); });
  assert.equal(short.following, true);

  const long = chat(2000);
  long.element.scrollTop = 0;
  act(() => { fireEvent.wheel(long.element, { deltaY: -100 }); });
  assert.equal(long.following, true, "already at the start");
});

test("a disclosure in a chat too short to scroll keeps following", () => {
  const view = chat(300);
  act(() => { fireEvent.click(view.toggle); });
  view.resize(380);
  assert.equal(view.following, true);
});

test("a wheel down at the end resumes; a reader far up stays where they are", () => {
  const view = chat(2000);
  act(() => { view.hook.result.current.hold(); });
  act(() => { fireEvent.wheel(view.element, { deltaY: 100 }); });
  assert.equal(view.following, true, "at the end there is nothing left to scroll, yet the reader asked for it");

  act(() => { view.hook.result.current.hold(); });
  view.element.scrollTop = 200;
  act(() => { fireEvent.wheel(view.element, { deltaY: 100 }); });
  view.resize(1800);
  assert.equal(view.following, false);
  assert.equal(view.element.scrollTop, 200);
});
