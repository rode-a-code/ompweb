import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
const { cleanup, fireEvent, render, screen, within } = await import("@testing-library/react/pure.js");

const { CacheStatusBanner } = await import("./CacheStatusBanner.tsx");
const { ChatInput } = await import("./ChatInput.tsx");
const { stubPhone } = await import("../tests/mobile-viewport.mjs");

const cleanups = [];
afterEach(() => {
  cleanup();
  while (cleanups.length > 0) cleanups.pop()();
  localStorage.clear();
});

const CACHED_AT = Date.UTC(2026, 11, 22, 9, 30);

function banner(props = {}) {
  return render(React.createElement(CacheStatusBanner, { state: "stale", cachedAt: CACHED_AT, onRetry() {}, inset: 16, ...props }));
}

test("a transcript the server has answered shows no banner", () => {
  const { container } = banner({ state: "live" });
  assert.equal(container.firstChild, null);
});

test("a cached transcript shows the updating pill and nothing to click", () => {
  const { container } = banner({ state: "cached" });
  const status = screen.getByRole("status");
  assert.equal(status.getAttribute("data-cache-state"), "cached");
  assert.equal(status.textContent, "Cached – updating…");
  assert.equal(container.querySelector("button"), null);
});

test("a stale transcript says it is offline and retries on click", () => {
  const retries = [];
  banner({ onRetry: () => retries.push("retry") });
  const status = screen.getByRole("status");
  assert.equal(status.getAttribute("data-cache-state"), "stale");
  assert.match(status.textContent, /^Offline – showing cached session from .+/);
  fireEvent.click(within(status).getByRole("button", { name: "Try again" }));
  assert.deepEqual(retries, ["retry"]);
});

test("compact keeps the stale bar to one truncated line and the pill to a tighter box, with the same words", () => {
  const roomy = banner();
  const roomyMessage = roomy.container.querySelector("span");
  assert.equal(roomyMessage.style.whiteSpace, "", "the roomy bar wraps");
  const roomyText = screen.getByRole("status").textContent;
  roomy.unmount();

  const tight = banner({ compact: true });
  const status = screen.getByRole("status");
  const message = tight.container.querySelector("span");
  assert.equal(status.textContent, roomyText, "same text, same retry");
  assert.equal(message.style.whiteSpace, "nowrap");
  assert.equal(message.style.textOverflow, "ellipsis");
  assert.equal(message.style.minWidth, "0px");
  assert.equal(message.getAttribute("title"), message.textContent, "the full message stays reachable");
  assert.ok(Number.parseFloat(status.style.marginBottom) < 8, "less room under the bar");
  assert.ok(Number.parseFloat(status.style.paddingTop) < 7, "less padding inside the bar");
  tight.unmount();

  const pill = banner({ state: "cached", compact: true });
  assert.ok(Number.parseFloat(screen.getByRole("status").style.marginBottom) < 8);
  pill.unmount();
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
