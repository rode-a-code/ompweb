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

test("the transcript keeps exactly the room the chips strip takes, and none without it", async () => {
  const observers = resizeObservers();
  let chips = 0;
  const layer = strip(() => chips);
  const hook = renderHook(() => useAttachmentOverlay(() => {}));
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

test("the follow owner is told of each new room once it is in the page", async () => {
  const observers = resizeObservers();
  let chips = 0;
  const layer = strip(() => chips);
  const seen = [];
  let committed = 0;
  const onRoomChange = () => seen.push(committed);
  const hook = renderHook(() => {
    const overlay = useAttachmentOverlay(onRoomChange);
    committed = overlay.height;
    return overlay;
  });
  act(() => hook.result.current.setLayer(layer));
  seen.length = 0;
  for (const next of [62, 98, 0]) {
    chips = next;
    await act(async () => observers[0].callback());
  }
  assert.deepEqual(seen, [62, 98, 0]);
});

test("with the composer hidden the hook hands out no layer and keeps no room, and both return when it shows", async () => {
  const observers = resizeObservers();
  let chips = 62;
  const layer = strip(() => chips);
  const onRoomChange = () => {};
  const hook = renderHook(({ active }) => useAttachmentOverlay(onRoomChange, active), { initialProps: { active: true } });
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
