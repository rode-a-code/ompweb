import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test, { afterEach, beforeEach } from "node:test";
import React from "react";
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react/pure.js");

const { ChatInput } = await import("./ChatInput.tsx");
const { translate } = await import("../lib/i18n/index.tsx");
const { clearDraft } = await import("../lib/draft-store");

const KEY = "chat-input-queued-wakeup";
const HEADER = "[Wake-up you set for yourself on 2026-12-30 at 19:31, due 2026-12-30T23:50:00+01:00. Sent by omp-web, not typed by the user.]";
const TEXT = `${HEADER}\n\nCheck the deploy`;
const ORIGIN = { v: 1, kind: "wakeup", sentAt: "2026-12-30T18:31:00.000Z", wakeup: { id: "w1", dueAt: "2026-12-30T23:50:00+01:00", setAt: new Date(2026, 11, 30, 19, 31).toISOString() } };

beforeEach(() => {
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
});
afterEach(() => {
  cleanup();
  clearDraft(KEY);
  localStorage.clear();
  delete window.matchMedia;
});

test("the expanded queue list names a wake-up without its bracketed header", () => {
  render(React.createElement(ChatInput, {
    draftKey: KEY,
    async onSend() { return { status: "accepted" }; },
    onAbort() {},
    isStreaming: true,
    queuedMessages: {
      followUp: [TEXT, "ordinary follow-up"],
      steering: [],
      messageOrigins: { followUp: [ORIGIN, null], steering: [] },
    },
  }));
  fireEvent.click(screen.getByText(translate("chatInput.expandQueued")));
  assert.match(document.body.textContent, /Wake-up/);
  assert.match(document.body.textContent, /Check the deploy/);
  assert.doesNotMatch(document.body.textContent, /\[Wake-up you set/);
  assert.match(document.body.textContent, /ordinary follow-up/);
});
