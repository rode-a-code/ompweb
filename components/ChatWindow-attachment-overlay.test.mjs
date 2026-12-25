import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test, { afterEach } from "node:test";
const { act, cleanup, renderHook } = await import("@testing-library/react/pure.js");

const { useAttachmentOverlay } = await import("./ChatWindow-attachment-overlay.tsx");

afterEach(() => cleanup());

/** Hands the ResizeObserver callback to the test, where nothing lays out by itself. */
function resizeObservers() {
  const observers = [];
  globalThis.ResizeObserver = class {
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }
    observe(target) {
      this.target = target;
    }
    disconnect() {
      this.disconnected = true;
    }
  };
  return observers;
}

/** The chips strip as the hook measures it: as tall as `height()` says. */
function strip(height) {
  const element = document.createElement("div");
  element.getBoundingClientRect = () => ({ height: height() });
  return element;
}

/** A transcript scroller as the hook reads it. `rooms` is the spacer's height at each of its next reads, in
 *  order: the measure sees the room the spacer has, the pin the room React just committed for it (the last value
 *  then holds until the test queues the next pair). */
function scroller({ top, height, content }, rooms = [0]) {
  const element = document.createElement("div");
  Object.defineProperties(element, {
    scrollTop: { value: top, writable: true, configurable: true },
    clientHeight: { value: height, configurable: true },
    scrollHeight: { get: () => content + (rooms.length > 1 ? rooms.shift() : rooms[0]), configurable: true },
  });
  return {
    element,
    next(before, after) {
      rooms.splice(0, rooms.length, before, after);
    },
  };
}

test("the transcript keeps exactly the room the chips strip takes, and none without it", async () => {
  const observers = resizeObservers();
  let chips = 0;
  const layer = strip(() => chips);
  const hook = renderHook(() => useAttachmentOverlay({ current: null }));
  assert.equal(hook.result.current.height, 0, "nothing is measured before there is a strip");

  act(() => hook.result.current.setLayer(layer));
  assert.equal(observers.length, 1);
  assert.equal(observers[0].target, layer, "the strip is watched: it wraps and changes with a chip's state");
  assert.equal(hook.result.current.height, 0, "an empty strip takes no room");

  chips = 62.4;
  await act(async () => observers[0].callback());
  assert.equal(hook.result.current.height, 63, "measured, rounded up to whole pixels");
  chips = 98;
  await act(async () => observers[0].callback());
  assert.equal(hook.result.current.height, 98);
  chips = 0;
  await act(async () => observers[0].callback());
  assert.equal(hook.result.current.height, 0, "the last chip gone, the room goes with it");

  act(() => hook.result.current.setLayer(null));
  assert.equal(hook.result.current.height, 0);
  hook.unmount();
  assert.equal(observers[0].disconnected, true);
});

test("a reader at the bottom of the transcript is kept there as the strip appears, changes and goes", async () => {
  const observers = resizeObservers();
  let chips = 0;
  const layer = strip(() => chips);
  // 600 px of transcript in a 500 px window, scrolled to its end.
  const transcript = scroller({ top: 100, height: 500, content: 600 });
  const hook = renderHook(() => useAttachmentOverlay({ current: transcript.element }));
  act(() => hook.result.current.setLayer(layer));

  transcript.next(0, 62);
  chips = 62;
  await act(async () => observers[0].callback());
  assert.equal(transcript.element.scrollTop, 662, "the strip appears: the reader is carried to the new end");
  transcript.next(62, 98);
  chips = 98;
  await act(async () => observers[0].callback());
  assert.equal(transcript.element.scrollTop, 698, "it grows: carried on");
  transcript.next(98, 0);
  chips = 0;
  await act(async () => observers[0].callback());
  assert.equal(transcript.element.scrollTop, 600, "it goes: back at the end, with nothing hidden under it");
});

test("a reader above the bottom is not moved by the strip", async () => {
  const observers = resizeObservers();
  let chips = 0;
  const layer = strip(() => chips);
  // 60 px short of the end: past the 24 px that still counts as "at the bottom".
  const transcript = scroller({ top: 40, height: 500, content: 600 });
  const hook = renderHook(() => useAttachmentOverlay({ current: transcript.element }));
  act(() => hook.result.current.setLayer(layer));

  let before = 0;
  for (const next of [62, 98, 0]) {
    transcript.next(before, next);
    before = next;
    chips = next;
    await act(async () => observers[0].callback());
    assert.equal(transcript.element.scrollTop, 40, `strip at ${next}px: the lines being read stay put`);
  }
});

test("with the composer hidden the hook hands out no layer and keeps no room, and both return when it shows", async () => {
  const observers = resizeObservers();
  let chips = 62;
  const layer = strip(() => chips);
  const scrollRef = { current: null };
  const hook = renderHook(({ active }) => useAttachmentOverlay(scrollRef, active), { initialProps: { active: true } });
  act(() => hook.result.current.setLayer(layer));
  assert.equal(hook.result.current.layer, layer);
  assert.equal(hook.result.current.height, 62);

  // Minimized, or an open ask covers the composer: the chips stay with the hidden composer, not over the transcript.
  hook.rerender({ active: false });
  assert.equal(hook.result.current.layer, null);
  assert.equal(hook.result.current.height, 0, "and reserve no room under the transcript's last line");
  assert.equal(observers[0].disconnected, true, "the hidden strip is no longer watched");

  chips = 44;
  hook.rerender({ active: true });
  assert.equal(hook.result.current.layer, layer, "the same layer is handed back");
  assert.equal(hook.result.current.height, 44, "measured afresh at its new height");
  assert.equal(observers.length, 2);
  assert.equal(observers[1].target, layer);
  hook.unmount();
  assert.equal(observers[1].disconnected, true);
});
