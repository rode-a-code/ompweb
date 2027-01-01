import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import bunRuntime from "../bin/bun-runtime.js";

// Bun 1.4.2's JIT miscompiles `splitValue` of jsdom's CSS parser (`getComputedStyle`, so every role query): once it is
// hot it loops and fills memory, in whichever test happens to run then. `bun` on PATH can be older than the project's.
if (Bun.semver.order(Bun.version, bunRuntime.MIN_BUN_VERSION) < 0) {
  throw new Error(`Bun ${Bun.version} is older than ${bunRuntime.MIN_BUN_VERSION} and loops in jsdom: run this project's Bun, \`npx bun test\`.`);
}

// Import before Testing Library so its DOM queries bind to this document.
// `bun test --parallel` gives every test file a fresh global, so nothing is torn down.
const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>", {
  url: "https://omp.test/",
  pretendToBeVisual: true,
});
const globals = {
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  EventTarget: dom.window.EventTarget,
  CustomEvent: dom.window.CustomEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  MouseEvent: dom.window.MouseEvent,
  FocusEvent: dom.window.FocusEvent,
  InputEvent: dom.window.InputEvent,
  MutationObserver: dom.window.MutationObserver,
  localStorage: dom.window.localStorage,
  sessionStorage: dom.window.sessionStorage,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
};
// A failed `assert.equal(elementA, elementB)` prints both in full, and an element leads to the whole page and React's
// tree: one such message took 29 GB. Here it names their tags instead.
const isNode = (value) => value instanceof dom.window.Node;
const named = (value) => isNode(value) ? `<${value.nodeName.toLowerCase()}> ${JSON.stringify((value.textContent ?? "").slice(0, 80))}` : String(value);
const { equal, notEqual } = assert;
assert.equal = assert.strictEqual = (actual, expected, message) => {
  if (!Object.is(actual, expected) && (isNode(actual) || isNode(expected))) assert.fail(`${message ?? "not the same element"}: ${named(actual)}, expected ${named(expected)}`);
  equal(actual, expected, message);
};
assert.notEqual = assert.notStrictEqual = (actual, expected, message) => {
  if (Object.is(actual, expected) && isNode(actual)) assert.fail(`${message ?? "the same element"}: ${named(actual)}`);
  notEqual(actual, expected, message);
};
for (const [key, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
