import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
const { act, cleanup, fireEvent, renderHook } = await import("@testing-library/react/pure.js");

const {
  COMPOSER_TEXTAREA_MAX_VAR,
  isKeyboardEntry,
  readSoftKeyboardOpen,
  softKeyboardCap,
  subscribeSoftKeyboardCollapse,
  subscribeSoftKeyboardOpen,
  useSoftKeyboardCollapse,
  useSoftKeyboardOpen,
} = await import("./useSoftKeyboardOpen.ts");
const { stubDesktop, stubMedia, stubPhone, stubViewport } = await import("../tests/mobile-viewport.mjs");

const cleanups = [];
afterEach(() => {
  cleanup();
  while (cleanups.length > 0) cleanups.pop()();
  document.body.replaceChildren();
  document.documentElement.style.removeProperty(COMPOSER_TEXTAREA_MAX_VAR);
});

/** Everything a phone has: touch primary pointer, phone width, a viewport. */
function phone(options) {
  const stub = stubPhone(options);
  cleanups.push(() => stub.restore());
  return stub;
}

function desktop(options) {
  const stub = stubDesktop(options);
  cleanups.push(() => stub.restore());
  return stub;
}

function field(tag = "textarea", attributes = {}) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  document.body.appendChild(element);
  return element;
}

const capVar = () => document.documentElement.style.getPropertyValue(COMPOSER_TEXTAREA_MAX_VAR);
const mount = () => renderHook(() => useSoftKeyboardOpen());
const focus = (element) => act(() => element.focus());
const blur = (element) => act(() => element.blur());

// ---- softKeyboardCap -----------------------------------------------------------

test("softKeyboardCap carves the textarea cap out of what the chrome leaves", () => {
  // 400 tall: 43 top bar + 150 transcript + 106 composer chrome leave 101; four fifths of it.
  assert.equal(softKeyboardCap(400), 80);
  assert.equal(softKeyboardCap(500), 160);
  assert.equal(softKeyboardCap(548), 199);
  assert.equal(softKeyboardCap(549), 200);
  assert.equal(softKeyboardCap(780), 200);
  assert.equal(softKeyboardCap(300), 72, "a very short window keeps three lines of room");
  assert.equal(softKeyboardCap(0), 72);
  assert.equal(softKeyboardCap(Number.NaN), 200);
  assert.equal(softKeyboardCap(Number.POSITIVE_INFINITY), 200);
});

// ---- which fields count --------------------------------------------------------

test("only fields that raise a soft keyboard count as typing", () => {
  const raising = [
    field("textarea"),
    field("input"),
    field("input", { type: "text" }),
    field("input", { type: "search" }),
    field("input", { type: "number" }),
    field("input", { type: "password" }),
    field("textarea", { inputmode: "text" }),
  ];
  const silent = [
    field("input", { type: "checkbox" }),
    field("input", { type: "radio" }),
    field("input", { type: "range" }),
    field("input", { type: "file" }),
    field("input", { type: "color" }),
    field("input", { type: "button" }),
    field("input", { type: "submit" }),
    field("textarea", { readonly: "" }),
    field("input", { disabled: "" }),
    field("textarea", { inputmode: "none" }),
    field("button"),
    field("select"),
    field("div"),
  ];
  for (const element of raising) assert.equal(isKeyboardEntry(element), true, element.outerHTML);
  for (const element of silent) assert.equal(isKeyboardEntry(element), false, element.outerHTML);
  assert.equal(isKeyboardEntry(null), false);
  assert.equal(isKeyboardEntry(window), false);
});

// ---- open / closed -------------------------------------------------------------

test("a desktop never reports the keyboard open", () => {
  const viewport = desktop();
  const hook = mount();
  const box = field();
  focus(box);
  fireEvent.pointerDown(box, { pointerType: "mouse" });
  assert.deepEqual(hook.result.current, { open: false, enabled: false });
  // Docked dev tools or a resized window shrink the viewport; no soft keyboard is involved.
  viewport.resize(400);
  assert.deepEqual(hook.result.current, { open: false, enabled: false });
  viewport.resize(800);
  assert.equal(document.activeElement, box, "a desktop keeps its focus");
  assert.equal(readSoftKeyboardOpen(), false);
  assert.equal(capVar(), "");
});

test("a narrow desktop window with a mouse is still a desktop", () => {
  cleanups.push(stubMedia({ fine: true, narrow: true }));
  const viewport = stubViewport({ width: 360 });
  cleanups.push(() => viewport.restore());
  const hook = mount();
  focus(field());
  viewport.resize(400);
  assert.equal(hook.result.current.open, false);
  assert.equal(capVar(), "");
});

test("touch + a focused textarea + a shrunken viewport is an open keyboard; blur closes it", () => {
  const viewport = phone();
  const hook = mount();
  const box = field();
  assert.deepEqual(hook.result.current, { open: false, enabled: true }, "a phone can raise a keyboard");

  focus(box);
  assert.equal(hook.result.current.open, false, "a focused field alone is not a keyboard");
  viewport.resize(400);
  assert.deepEqual(hook.result.current, { open: true, enabled: true });
  assert.equal(readSoftKeyboardOpen(), true);
  assert.equal(capVar(), "80px", "the composer textarea gets its cap while the keyboard is up");

  blur(box);
  assert.equal(hook.result.current.open, false);
  assert.equal(readSoftKeyboardOpen(), false);
  assert.equal(capVar(), "", "the cap goes with the keyboard");
});

test("focus that arrives after the viewport shrank opens it too", () => {
  const viewport = phone();
  const hook = mount();
  const box = field();
  viewport.resize(400);
  assert.equal(hook.result.current.open, false, "a shrunken viewport without a typing field is not typing");
  focus(box);
  assert.equal(hook.result.current.open, true);
});

test("a hardware keyboard resizes nothing, so nothing reads as open", () => {
  phone();
  const hook = mount();
  const box = field();
  fireEvent.pointerDown(box, { pointerType: "touch" });
  focus(box);
  assert.deepEqual(hook.result.current, { open: false, enabled: true });
  assert.equal(capVar(), "");
});

test("fields that raise no keyboard never open it", () => {
  const viewport = phone();
  const hook = mount();
  viewport.resize(400);
  for (const element of [
    field("input", { type: "checkbox" }),
    field("input", { type: "radio" }),
    field("button"),
    field("textarea", { readonly: "" }),
    field("textarea", { inputmode: "none" }),
    field("input", { disabled: "" }),
  ]) {
    focus(element);
    assert.equal(hook.result.current.open, false, element.outerHTML);
  }
  assert.equal(capVar(), "");
});

test("moving focus straight from one field to another never reads as a blur", () => {
  const viewport = phone();
  const hook = mount();
  const first = field();
  const second = field("input", { type: "text" });
  focus(first);
  viewport.resize(400);
  const seen = [];
  const unsubscribe = subscribeSoftKeyboardOpen(() => seen.push(readSoftKeyboardOpen()));
  try {
    focus(second);
    assert.equal(hook.result.current.open, true);
    assert.deepEqual(seen, [], "the state never flickered while focus moved");
    // ...but moving to something silent does close it.
    focus(field("button"));
    assert.equal(hook.result.current.open, false);
    assert.deepEqual(seen, [false]);
  } finally {
    unsubscribe();
  }
});

test("a collapsed keyboard closes the state but never takes focus from the field", () => {
  const viewport = phone();
  const hook = mount();
  const box = field();
  focus(box);
  viewport.resize(400);
  assert.equal(hook.result.current.open, true);
  // Back button / swipe: the field keeps focus. Releasing it is the caller's call
  // (see useSoftKeyboardCollapse): the composer must keep its caret.
  viewport.resize(800);
  assert.equal(hook.result.current.open, false);
  assert.equal(document.activeElement, box);
  assert.equal(capVar(), "");
});

test("a keyboard laid over the page (no layout resize) is detected on the visual viewport", () => {
  const viewport = phone();
  const hook = mount();
  const box = field();
  focus(box);
  viewport.resize(400, { layout: false });
  assert.equal(hook.result.current.open, true);
  assert.equal(capVar(), "80px", "the cap follows the visible area");
  viewport.resize(800, { layout: false });
  assert.equal(hook.result.current.open, false);
  assert.equal(document.activeElement, box);
});

test("an overlaid keyboard shows on a fine-pointer device as well, but never caps a desktop composer", () => {
  const viewport = desktop();
  const hook = mount();
  focus(field());
  viewport.resize(400, { layout: false });
  assert.deepEqual(hook.result.current, { open: true, enabled: true });
  assert.equal(capVar(), "", "the textarea cap is a phone-width rule");
});

test("rotation with the keyboard up is not a collapse; the later collapse still is", () => {
  const viewport = phone({ height: 780, width: 360 });
  const hook = mount();
  const box = field();
  focus(box);
  viewport.resize(400);
  assert.equal(hook.result.current.open, true);
  // Landscape, keyboard still up: a new width and an even shorter visible area.
  viewport.resize(200, { width: 780 });
  assert.equal(hook.result.current.open, true);
  assert.equal(document.activeElement, box, "rotation must not take the field away");
  assert.equal(capVar(), "72px");
  // Back button in landscape: the visible area grows by the keyboard (past the short-window line too).
  viewport.resize(450);
  assert.equal(hook.result.current.open, false);
  assert.equal(document.activeElement, box);
});

test("the cap is recomputed while the keyboard stays up", () => {
  const viewport = phone({ height: 800 });
  mount();
  focus(field());
  viewport.resize(500);
  assert.equal(capVar(), "160px");
  viewport.resize(400);
  assert.equal(capVar(), "80px");
  viewport.resize(300);
  assert.equal(capVar(), "72px");
});

test("a tablet-width page reads the keyboard but leaves the composer cap alone", () => {
  cleanups.push(stubMedia());
  const viewport = stubViewport({ width: 900 });
  cleanups.push(() => viewport.restore());
  const hook = mount();
  focus(field());
  viewport.resize(400);
  assert.equal(hook.result.current.open, true);
  assert.equal(capVar(), "");
});

test("without a visual-viewport API the layout viewport stands in", () => {
  const viewport = phone({ visual: false });
  const hook = mount();
  const box = field();
  focus(box);
  viewport.resize(400);
  assert.equal(hook.result.current.open, true);
  viewport.resize(800);
  assert.equal(hook.result.current.open, false);
});

test("a page without matchMedia reads as a desktop", () => {
  const original = window.matchMedia;
  delete window.matchMedia;
  cleanups.push(() => { if (original) window.matchMedia = original; });
  const viewport = stubViewport({ width: 360 });
  cleanups.push(() => viewport.restore());
  const hook = mount();
  focus(field());
  viewport.resize(400);
  assert.deepEqual(hook.result.current, { open: false, enabled: false });
});

test("a field that was already focused when tracking started counts", () => {
  const viewport = phone();
  const box = field();
  box.focus();
  const hook = mount();
  viewport.resize(400);
  assert.equal(hook.result.current.open, true);
});

test("a slow poll notices a keyboard that raised no resize event", async () => {
  const viewport = phone();
  const hook = mount();
  focus(field());
  viewport.silent(400);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 650)); });
  assert.equal(hook.result.current.open, true);
});

test("a touch window already short when a field gets focus reads as typing, with no shrink seen", () => {
  // QA-style: the page loaded at 400 tall, or the resize came before the first focus.
  phone({ height: 400 });
  const hook = mount();
  assert.equal(hook.result.current.open, false, "no field has focus yet");
  focus(field());
  assert.equal(hook.result.current.open, true);
  assert.equal(capVar(), "80px");
});

test("the short-window rule needs touch, a typing field and a window under 440px", () => {
  const viewport = phone({ height: 440 });
  const hook = mount();
  focus(field());
  assert.equal(hook.result.current.open, false, "440 is not short");
  viewport.resize(439);
  assert.equal(hook.result.current.open, true);
  focus(field("button"));
  assert.equal(hook.result.current.open, false, "a button raises no keyboard");
});

test("a short desktop window is not a keyboard", () => {
  desktop({ height: 400 });
  const hook = mount();
  const box = field();
  focus(box);
  fireEvent.pointerDown(box, { pointerType: "mouse" });
  assert.deepEqual(hook.result.current, { open: false, enabled: false });
});

// ---- collapse ------------------------------------------------------------------

test("a collapse subscriber hears each real collapse once, with the field still focused", () => {
  const viewport = phone();
  const heard = [];
  cleanups.push(subscribeSoftKeyboardCollapse(() => heard.push(document.activeElement)));
  const box = field();
  focus(box);
  viewport.resize(400);
  assert.deepEqual(heard, [], "opening is not a collapse");
  viewport.resize(800);
  assert.deepEqual(heard, [box], "told after the fact; the tracker took no focus itself");
  viewport.resize(800);
  assert.equal(heard.length, 1, "a collapse already seen is not heard twice");
});

test("rotating with the keyboard up is no collapse for a collapse subscriber either", () => {
  const viewport = phone({ height: 780, width: 360 });
  let heard = 0;
  cleanups.push(subscribeSoftKeyboardCollapse(() => { heard += 1; }));
  focus(field());
  viewport.resize(400);
  viewport.resize(200, { width: 780 });
  assert.equal(heard, 0);
  viewport.resize(360);
  assert.equal(heard, 1);
});

test("a desktop window resizing never reports a collapse", () => {
  const viewport = desktop();
  let heard = 0;
  cleanups.push(subscribeSoftKeyboardCollapse(() => { heard += 1; }));
  const box = field();
  focus(box);
  fireEvent.pointerDown(box, { pointerType: "mouse" });
  viewport.resize(400);
  viewport.resize(800);
  assert.equal(heard, 0);
});

test("a collapse listener may release focus without confusing the shared state", () => {
  const viewport = phone();
  const hook = mount();
  const box = field();
  focus(box);
  viewport.resize(400);
  cleanups.push(subscribeSoftKeyboardCollapse(() => document.activeElement?.blur()));
  viewport.resize(800);
  assert.notEqual(document.activeElement, box);
  assert.deepEqual(hook.result.current, { open: false, enabled: true });
});

test("useSoftKeyboardCollapse calls its latest callback while active, and tracking ends with it", () => {
  const viewport = phone();
  const calls = [];
  const hook = renderHook(
    ({ tag, active }) => useSoftKeyboardCollapse(() => calls.push(tag), active),
    { initialProps: { tag: "a", active: true } },
  );
  focus(field());
  const collapse = () => { viewport.resize(400); viewport.resize(800); };
  viewport.resize(400);
  hook.rerender({ tag: "b", active: true });
  viewport.resize(800);
  assert.deepEqual(calls, ["b"]);

  hook.rerender({ tag: "c", active: false });
  collapse();
  assert.deepEqual(calls, ["b"], "inactive hears nothing");
  hook.rerender({ tag: "d", active: true });
  collapse();
  assert.deepEqual(calls, ["b", "d"]);

  hook.unmount();
  viewport.resize(400);
  assert.equal(capVar(), "", "nothing tracks once the only subscriber is gone");
  assert.equal(readSoftKeyboardOpen(), false);
});

// ---- subscription lifecycle ----------------------------------------------------

test("the last unsubscribe stops tracking and clears the cap", () => {
  const viewport = phone();
  const hook = mount();
  const second = mount();
  focus(field());
  viewport.resize(400);
  assert.equal(capVar(), "80px");

  hook.unmount();
  assert.equal(capVar(), "80px", "another subscriber is still tracking");
  second.unmount();
  assert.equal(capVar(), "");
  assert.equal(readSoftKeyboardOpen(), false);
  // Nothing listens any more: a later resize must not throw or set anything.
  viewport.resize(300);
  assert.equal(capVar(), "");
});

test("subscribers hear every change, once, and the unsubscribe is idempotent", () => {
  const viewport = phone();
  const calls = [];
  const unsubscribe = subscribeSoftKeyboardOpen(() => calls.push(readSoftKeyboardOpen()));
  const box = field();
  calls.length = 0;
  focus(box);
  assert.deepEqual(calls, []);
  viewport.resize(400);
  assert.deepEqual(calls, [true]);
  viewport.resize(380);
  assert.deepEqual(calls, [true], "the same state is not announced twice");
  blur(box);
  assert.deepEqual(calls, [true, false]);
  unsubscribe();
  unsubscribe();
  focus(box);
  viewport.resize(300);
  assert.deepEqual(calls, [true, false]);
});

test("server rendering sees a closed keyboard", () => {
  function Probe() {
    const { open, enabled } = useSoftKeyboardOpen();
    return React.createElement("span", null, `${open}/${enabled}`);
  }
  assert.equal(renderToStaticMarkup(React.createElement(Probe)), "<span>false/false</span>");
});
