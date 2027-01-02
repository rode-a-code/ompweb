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

const JOB_HEADER = `[Scheduled job "Nightly deploy", due 2027-01-02T08:00:00+01:00. Sent by omp-web, not typed by the user. Nobody is watching: decide small things yourself. End your last answer with one line: "Result: <one short sentence>", "No change: <one short sentence>" or "Failed: <one short sentence>".]`;
const JOB_TEXT = `${JOB_HEADER}\n\nRun the deploy`;
const JOB_ORIGIN = { v: 1, kind: "job", sentAt: "2027-01-02T07:00:00.000Z", job: { id: "j1", runId: "r1", name: "Nightly deploy", dueAt: "2027-01-02T08:00:00+01:00", manual: true } };

test("the expanded queue list names a scheduled job without its bracketed header", () => {
  render(React.createElement(ChatInput, {
    draftKey: KEY,
    async onSend() { return { status: "accepted" }; },
    onAbort() {},
    isStreaming: true,
    queuedMessages: {
      followUp: [JOB_TEXT, "ordinary follow-up"],
      steering: [],
      messageOrigins: { followUp: [JOB_ORIGIN, null], steering: [] },
    },
  }));
  fireEvent.click(screen.getByText(translate("chatInput.expandQueued")));
  assert.match(document.body.textContent, /Scheduled job/);
  assert.match(document.body.textContent, /Nightly deploy/);
  assert.match(document.body.textContent, /Run the deploy/);
  assert.doesNotMatch(document.body.textContent, /\[Scheduled job/);
  assert.match(document.body.textContent, /ordinary follow-up/);
});

test("a steer on its way into omp's queue has its row at once, without actions, and is never listed twice", () => {
  const arriving = { id: "steer-1", mode: "steer", message: "please also check the phone", state: "sending", createdAt: 1, local: true };
  const strip = (props) => {
    const { container } = render(React.createElement(ChatInput, { async onSend() { return { status: "accepted" }; }, onAbort() {}, onRemoveQueuedMessage: async () => [], isStreaming: true, ...props }));
    return container.querySelector('[aria-label="Queued prompts"]');
  };
  const early = strip({ queuedMessages: { followUp: [], steering: [] }, heldMessages: [arriving], arrivingMessages: [arriving] });
  assert.match(early.textContent, /Queued steer.*please also check the phone/);
  assert.equal(early.querySelector("[data-queued-status]"), null, "one line: a status line would make the row taller for a moment");
  assert.deepEqual([...early.querySelectorAll("button")].map((button) => button.disabled), [true, true]);

  const listed = strip({
    queuedMessages: { followUp: [], steering: [arriving.message], clientMessageIds: { followUp: [], steering: ["steer-1"] } },
    heldMessages: [arriving], arrivingMessages: [arriving],
  });
  assert.equal(listed.textContent.split("please also check the phone").length, 2);
  assert.deepEqual([...listed.querySelectorAll("button")].map((button) => button.disabled), [false, false]);
});
