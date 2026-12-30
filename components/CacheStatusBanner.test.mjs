import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react/pure.js");

const { CacheStatusBanner } = await import("./CacheStatusBanner.tsx");
const { ChatInput } = await import("./ChatInput.tsx");
const { stubPhone } = await import("../tests/mobile-viewport.mjs");
const { translate } = await import("../lib/i18n/index.tsx");
const { trackSessionLoad } = await import("../lib/session-load-progress.ts");

const cleanups = [];
afterEach(() => {
  cleanup();
  while (cleanups.length > 0) cleanups.pop()();
  localStorage.clear();
});

const CACHED_AT = Date.UTC(2026, 11, 22, 9, 30);

function banner(props = {}) {
  return render(React.createElement(CacheStatusBanner, { state: "stale", cachedAt: CACHED_AT, onRetry() {}, ...props }));
}

function fakeTimers(t, now) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], ...(now === undefined ? {} : { now }) });
}

test("a live transcript shows no pill", (t) => {
  fakeTimers(t);
  const { container } = banner({ state: "live" });
  assert.equal(container.firstChild, null);
  act(() => t.mock.timers.tick(5000));
  assert.equal(container.firstChild, null);
});

test("a cached transcript waits 400 ms before showing the updating pill", (t) => {
  fakeTimers(t);
  banner({ state: "cached" });
  assert.equal(screen.queryByRole("status"), null);
  act(() => t.mock.timers.tick(399));
  assert.equal(screen.queryByRole("status"), null);
  act(() => t.mock.timers.tick(1));
  const status = screen.getByRole("status");
  assert.equal(status.getAttribute("data-cache-state"), "cached");
  assert.ok(status.textContent.includes(translate("sessionCache.updating")));
  assert.equal(within(status).queryByRole("button"), null);
});

test("a cached pill shows how long the server has taken once 3 s pass", (t) => {
  fakeTimers(t);
  t.mock.method(performance, "now", () => Date.now());
  const load = trackSessionLoad();
  t.after(() => load.done());
  banner({ state: "cached" });
  act(() => t.mock.timers.tick(2500));
  assert.equal(screen.getByRole("status").textContent, translate("sessionCache.updating"));
  act(() => t.mock.timers.tick(500));
  assert.equal(screen.getByRole("status").textContent, translate("sessionCache.updating") + translate("sessionCache.waited", { seconds: 3 }));
});

test("a retry from the offline pill turns into the updating pill without a gap", (t) => {
  fakeTimers(t, CACHED_AT + 60_000);
  const view = banner({ state: "stale" });
  view.rerender(React.createElement(CacheStatusBanner, { state: "cached", cachedAt: CACHED_AT, onRetry() {} }));
  assert.equal(screen.getByRole("status").getAttribute("data-cache-state"), "cached");
  act(() => t.mock.timers.tick(100));
  assert.equal(screen.getByRole("status").getAttribute("data-cache-state"), "cached");
  view.rerender(React.createElement(CacheStatusBanner, { state: "live", cachedAt: CACHED_AT, onRetry() {} }));
  assert.equal(screen.getByRole("status").getAttribute("data-cache-state"), "done");
});

test("cached→live shows Up to date only when the pill was on screen, then fades and unmounts", (t) => {
  fakeTimers(t);
  const view = banner({ state: "cached" });
  act(() => t.mock.timers.tick(400));
  assert.equal(screen.getByRole("status").getAttribute("data-cache-state"), "cached");
  view.rerender(React.createElement(CacheStatusBanner, { state: "live", cachedAt: CACHED_AT, onRetry() {} }));
  const done = screen.getByRole("status");
  assert.equal(done.getAttribute("data-cache-state"), "done");
  assert.ok(done.textContent.includes(translate("sessionCache.upToDate")));
  assert.equal(within(done).queryByRole("button"), null);
  act(() => t.mock.timers.tick(2599));
  assert.equal(screen.getByRole("status").classList.contains("is-fading"), false);
  act(() => t.mock.timers.tick(1));
  assert.equal(screen.getByRole("status").classList.contains("is-fading"), true);
  act(() => t.mock.timers.tick(699));
  assert.ok(screen.queryByRole("status"), "still mounted while fading");
  act(() => t.mock.timers.tick(1));
  assert.equal(screen.queryByRole("status"), null);
});

test("cached→live before 400 ms shows nothing", (t) => {
  fakeTimers(t);
  const view = banner({ state: "cached" });
  act(() => t.mock.timers.tick(399));
  view.rerender(React.createElement(CacheStatusBanner, { state: "live", cachedAt: CACHED_AT, onRetry() {} }));
  assert.equal(screen.queryByRole("status"), null);
  act(() => t.mock.timers.tick(5000));
  assert.equal(screen.queryByRole("status"), null);
});

test("a stale transcript shows the offline pill at once and retries on click", (t) => {
  fakeTimers(t, CACHED_AT + 60_000);
  const retries = [];
  banner({ state: "stale", onRetry: () => retries.push("retry") });
  const status = screen.getByRole("status");
  assert.equal(status.getAttribute("data-cache-state"), "stale");
  const time = new Date(CACHED_AT).toLocaleTimeString("en", { timeStyle: "short" });
  const message = translate("sessionCache.offline", { time });
  assert.ok(status.textContent.includes(message));
  assert.equal(status.getAttribute("title"), message);
  const retry = within(status).getByRole("button", { name: translate("chatWindow.retry") });
  assert.ok(retry.classList.contains("load-retry-button"));
  fireEvent.click(retry);
  assert.deepEqual(retries, ["retry"]);
});

test("stale→live shows Up to date", (t) => {
  fakeTimers(t, CACHED_AT + 60_000);
  const view = banner({ state: "stale" });
  assert.equal(screen.getByRole("status").getAttribute("data-cache-state"), "stale");
  view.rerender(React.createElement(CacheStatusBanner, { state: "live", cachedAt: CACHED_AT, onRetry() {} }));
  const done = screen.getByRole("status");
  assert.equal(done.getAttribute("data-cache-state"), "done");
  assert.ok(done.textContent.includes(translate("sessionCache.upToDate")));
});

test("a phone uses the short offline copy, keeps the full message in its title, and clears the scroll button", (t) => {
  const phone = stubPhone();
  cleanups.push(() => phone.restore());
  fakeTimers(t, CACHED_AT + 60_000);
  banner({ state: "stale" });
  const status = screen.getByRole("status");
  const time = new Date(CACHED_AT).toLocaleTimeString("en", { timeStyle: "short" });
  assert.ok(status.textContent.includes(translate("sessionCache.offlineShort", { time })));
  assert.equal(status.getAttribute("title"), translate("sessionCache.offline", { time }));
  assert.equal(status.style.maxWidth.replace(/\s+/g, ""), "calc(100%-120px)");
});

test("with reduced motion the Up to date pill unmounts at 2.6 s without fading", (t) => {
  const original = window.matchMedia;
  window.matchMedia = (query) => ({
    matches: query === "(prefers-reduced-motion: reduce)",
    addEventListener() {},
    removeEventListener() {},
  });
  cleanups.push(() => {
    if (original) window.matchMedia = original;
    else delete window.matchMedia;
  });
  fakeTimers(t);
  const view = banner({ state: "cached" });
  act(() => t.mock.timers.tick(400));
  view.rerender(React.createElement(CacheStatusBanner, { state: "live", cachedAt: CACHED_AT, onRetry() {} }));
  assert.equal(screen.getByRole("status").getAttribute("data-cache-state"), "done");
  act(() => t.mock.timers.tick(2599));
  assert.ok(screen.getByRole("status"));
  act(() => t.mock.timers.tick(1));
  assert.equal(screen.queryByRole("status"), null);
});

test("a phone composer blocked by a cached or offline transcript keeps its icon-only Send, disabled and named", async () => {
  const phone = stubPhone();
  cleanups.push(() => phone.restore());
  const sent = [];
  const { container } = render(React.createElement(ChatInput, {
    async onSend(message) { sent.push(message); return { status: "accepted" }; },
    onAbort() {},
    submissionBlocked: true,
    isStreaming: false,
  }));
  fireEvent.change(container.querySelector("textarea"), { target: { value: "typed while offline" } });
  const send = within(container.querySelector(".composer-toolbar")).getByRole("button", { name: "Send" });
  assert.equal(send.disabled, true);
  assert.ok(send.classList.contains("composer-primary-action"));
  assert.equal(send.querySelector(".sr-only")?.textContent, "Send");
  assert.ok(send.querySelector("svg"), "still the arrow icon");
  fireEvent.click(send);
  fireEvent.keyDown(container.querySelector("textarea"), { key: "Enter" });
  assert.deepEqual(sent, []);
});
