import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";

const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react/pure.js");

const { PromptCacheControl } = await import("./PromptCacheControl.tsx");

const MINUTE = 60_000;

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

const entry = (expiresAt, withCache = 0.06, withoutCache = 1.1) => ({ kind: "entry", expiresAt, withCache, withoutCache });
const otherModel = (tokens) => ({ kind: "otherModel", tokens });
const el = (info, extra = {}) => React.createElement(PromptCacheControl, { info, modelName: "Opus 5.6", isMobile: false, ...extra });
const chip = () => screen.queryByRole("button", { name: /Cached|Cache expired|Not cached/ });
const panel = () => screen.queryByRole("dialog", { name: "Prompt cache" });

test("nothing renders without a cache answer", () => {
  const view = render(el(null));
  assert.equal(view.container.innerHTML, "");
  assert.equal(chip(), null);
});

test("an alive entry shows the minutes left; an expired one and another model's are warnings", () => {
  const view = render(el(entry(Date.now() + 41 * MINUTE - 1000)));
  assert.equal(chip().textContent, "Cached 41 min");
  assert.equal(chip().getAttribute("aria-label"), "Cached 41 min");
  assert.equal(chip().getAttribute("aria-haspopup"), "dialog");
  assert.ok(!chip().className.includes("is-cold"));

  view.rerender(el(entry(Date.now() - 1000)));
  assert.equal(chip().textContent, "Cache expired");
  assert.equal(chip().getAttribute("aria-label"), "Cache expired");
  assert.ok(chip().className.includes("is-cold"));

  view.rerender(el(otherModel(118_000)));
  assert.equal(chip().textContent, "Not cached");
  assert.ok(chip().className.includes("is-cold"));

  view.rerender(el(entry(Date.now() + MINUTE), { isMobile: true }));
  assert.ok(chip().className.includes("is-phone"));
});

test("the chip keeps its own clock: the minute turns and the entry expires without a new prop", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  render(el(entry(Date.now() + 41 * MINUTE + 30_000)));
  assert.equal(chip().textContent, "Cached 42 min");
  act(() => t.mock.timers.tick(30_000));
  assert.equal(chip().textContent, "Cached 41 min");
  act(() => t.mock.timers.tick(MINUTE));
  assert.equal(chip().textContent, "Cached 40 min");
  for (let minute = 0; minute < 40; minute++) act(() => t.mock.timers.tick(MINUTE));
  assert.equal(chip().textContent, "Cache expired");
});

test("while a run is active an entry past its time is not called expired", () => {
  const view = render(el(entry(Date.now() - 1000), { running: true }));
  assert.equal(chip(), null);
  view.rerender(el(entry(Date.now() + 5 * MINUTE), { running: true }));
  assert.equal(chip().textContent, "Cached 5 min");
  view.rerender(el(entry(Date.now() - 1000)));
  assert.equal(chip().textContent, "Cache expired");
});

test("a hidden tab's stale clock is corrected when the page is seen again", (t) => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  render(el(entry(now + 10 * MINUTE)));
  assert.equal(chip().textContent, "Cached 10 min");
  // The tab slept: its timers were throttled, but the time is gone all the same.
  act(() => {
    now += 9 * MINUTE;
    document.dispatchEvent(new window.Event("visibilitychange"));
  });
  assert.equal(chip().textContent, "Cached 1 min");
});

test("the open panel prices the next message and marks the figure that applies", () => {
  const view = render(el(entry(Date.now() + 41 * MINUTE)));
  fireEvent.click(chip());
  assert.equal(chip().getAttribute("aria-expanded"), "true");
  assert.equal(document.activeElement, panel());
  assert.match(panel().textContent, /^Prompt cache41 min/);
  assert.match(panel().textContent, /Next message: about \$0\.06 with the cache, \$1\.10 without it\./);
  assert.deepEqual([...panel().querySelectorAll(".prompt-cache-costs span, .prompt-cache-costs b")].map((node) => node.textContent), [
    "With the cache", "$0.06", "Without it", "$1.10",
  ]);
  assert.equal(panel().querySelector(".prompt-cache-costs b.on").textContent, "$0.06");
  assert.match(panel().textContent, /It stays cached for about 41 min more\. Each message starts the time again\./);
  assert.match(panel().textContent, /Estimate at API prices, without the answer itself\./);

  // Expiring while open switches the content in place.
  view.rerender(el(entry(Date.now() - MINUTE)));
  assert.ok(panel(), "the panel stays open");
  assert.match(panel().textContent, /^Prompt cacheCache expired/);
  assert.match(panel().textContent, /Next message: about \$1\.10\. The cache has expired, so the whole chat is sent again\./);
  assert.equal(panel().querySelector(".prompt-cache-costs b.on").textContent, "$1.10");
  assert.match(panel().textContent, /After this message the chat is cached again\./);
});

test("without prices the panel states what happens and drops the table", () => {
  const view = render(el(entry(Date.now() + 41 * MINUTE, null, null)));
  fireEvent.click(chip());
  assert.match(panel().textContent, /The next message reuses the cached chat\./);
  assert.equal(panel().querySelector(".prompt-cache-costs"), null);
  assert.match(panel().textContent, /It stays cached for about 41 min more\./);
  assert.doesNotMatch(panel().textContent, /Estimate at API prices/);

  view.rerender(el(entry(Date.now() - MINUTE, null, null)));
  assert.match(panel().textContent, /The cache has expired, so the next message sends the whole chat again\./);

  view.rerender(el(otherModel(118_000)));
  assert.match(panel().textContent, /^Prompt cacheNot cached/);
  assert.match(panel().textContent, /Opus 5\.6 has no cached copy of this chat, so the next message sends all of it \(118k tokens\)\./);
  assert.equal(chip().getAttribute("aria-expanded"), "true");
});

test("Escape closes the panel and hands the focus back; so does a click outside", () => {
  const field = document.body.appendChild(document.createElement("textarea"));
  field.focus();
  render(el(entry(Date.now() + 41 * MINUTE)));
  fireEvent.click(chip());
  assert.equal(document.activeElement, panel());
  fireEvent.keyDown(panel(), { key: "Escape" });
  assert.equal(panel(), null);
  assert.equal(chip().getAttribute("aria-expanded"), "false");
  assert.equal(document.activeElement, field);

  fireEvent.click(chip());
  assert.ok(panel());
  fireEvent.mouseDown(document.body);
  assert.equal(panel(), null);

  // The chip toggles too.
  fireEvent.click(chip());
  assert.ok(panel());
  fireEvent.click(chip());
  assert.equal(panel(), null);
});

test("the composer is told when the panel opens and can close it", () => {
  const opens = [];
  const handle = { current: null };
  render(el(entry(Date.now() + 41 * MINUTE), { onOpenChange: (open) => opens.push(open), ref: handle }));
  fireEvent.click(chip());
  assert.deepEqual(opens, [true]);
  act(() => handle.current.close());
  assert.equal(panel(), null);
  assert.deepEqual(opens, [true, false]);
});
