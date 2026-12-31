import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

const { FONT_WAIT_MS, themeFontsReady } = await import("./theme-fonts.ts");

const root = document.documentElement;
const withFonts = (load) => Object.defineProperty(document, "fonts", { configurable: true, value: { load } });
afterEach(() => {
  delete document.fonts;
  root.removeAttribute("style");
});

test("waits until every font the theme names is loaded", async () => {
  root.style.setProperty("--font-sans", '"Geist Variable", sans-serif');
  root.style.setProperty("--font-mono", '"JetBrains Mono Variable", monospace');
  const loads = new Map();
  withFonts((font) => new Promise((resolve) => loads.set(font, resolve)));
  let ready = false;
  const waiting = themeFontsReady().then(() => { ready = true; });
  assert.deepEqual([...loads.keys()], ['16px "Geist Variable", sans-serif', '16px "JetBrains Mono Variable", monospace']);
  loads.get('16px "Geist Variable", sans-serif')();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(ready, false, "the second font is still loading");
  loads.get('16px "JetBrains Mono Variable", monospace')();
  await waiting;
});

test("a font that never comes, or fails, does not keep the page from starting", async () => {
  root.style.setProperty("--font-sans", "Slow");
  withFonts(() => new Promise(() => {}));
  const started = performance.now();
  await themeFontsReady();
  assert.ok(performance.now() - started >= FONT_WAIT_MS - 20);
  withFonts(() => Promise.reject(new Error("no such font")));
  await themeFontsReady();
});
