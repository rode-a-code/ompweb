import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const { OriginMessageView } = await import("./OriginMessageView.tsx");
const { formatJobHeader } = await import("../lib/message-origin.ts");

const HEADER = "[Wake-up you set for yourself on 2026-12-30 at 19:31, due 2026-12-30T23:50:00+01:00. Sent by omp-web, not typed by the user.]";
const raw = `${HEADER}\n\nCheck **the deploy**\nand report back.`;
const setAt = new Date(2026, 11, 30, 19, 31).toISOString();
const origin = (extra = {}) => ({
  v: 1,
  kind: "wakeup",
  sentAt: "2026-12-30T18:31:00.000Z",
  ...extra,
});

test("a wake-up card names the wake-up, the set time and shows the note as plain text without the header", () => {
  const html = renderToStaticMarkup(React.createElement(OriginMessageView, {
    message: { role: "user", content: raw, origin: origin({ wakeup: { id: "w1", dueAt: "2026-12-30T23:50:00+01:00", setAt } }) },
  }));
  assert.match(html, /Wake-up/);
  assert.match(html, /set at 07:31 PM/);
  assert.ok(html.includes('class="lucide lucide-alarm-clock') || html.includes("lucide-alarm-clock"), "an alarm clock icon");
  assert.match(html, /Check \*\*the deploy\*\*/);
  assert.match(html, /and report back\./);
  assert.doesNotMatch(html, /<strong>the deploy<\/strong>/, "the note is not markdown");
  assert.doesNotMatch(html, /\[Wake-up you set/, "the bracketed header is not the card body");
});

test("a wake-up card still works when the payload was stripped by an older daemon", () => {
  const html = renderToStaticMarkup(React.createElement(OriginMessageView, {
    message: { role: "user", content: raw, origin: origin() },
  }));
  assert.match(html, /Wake-up/);
  assert.match(html, /Check \*\*the deploy\*\*/);
  assert.doesNotMatch(html, /set at /);
  assert.doesNotMatch(html, /\[Wake-up you set/);
});

const jobHeader = formatJobHeader("Nightly deploy", "2027-01-02T08:00:00+01:00");
const jobRaw = `${jobHeader}\n\nRun **the deploy**\nand report back.`;
const jobOrigin = {
  v: 1,
  kind: "job",
  sentAt: "2027-01-02T07:00:00.000Z",
  job: { id: "j1", runId: "r1", name: "Nightly deploy", dueAt: "2027-01-02T08:00:00+01:00", late: true, manual: true },
};

test("a job card names the job, its flags and shows the prompt as plain text without the header", () => {
  const html = renderToStaticMarkup(React.createElement(OriginMessageView, {
    message: { role: "user", content: jobRaw, origin: jobOrigin },
  }));
  assert.match(html, /Scheduled job/);
  assert.match(html, /Nightly deploy/);
  assert.match(html, /ran late/);
  assert.match(html, /started by you/);
  assert.ok(html.includes("lucide-calendar-clock"), "a calendar clock icon");
  assert.match(html, /Run \*\*the deploy\*\*/);
  assert.match(html, /and report back\./);
  assert.doesNotMatch(html, /<strong>the deploy<\/strong>/, "the prompt is not markdown");
  assert.doesNotMatch(html, /\[Scheduled job/, "the bracketed header is not the card body");
});

test("a job card still works when the payload was stripped by an older daemon", () => {
  const html = renderToStaticMarkup(React.createElement(OriginMessageView, {
    message: { role: "user", content: jobRaw, origin: { v: 1, kind: "job", sentAt: jobOrigin.sentAt } },
  }));
  assert.match(html, /Scheduled job/);
  assert.match(html, /Run \*\*the deploy\*\*/);
  assert.doesNotMatch(html, /ran late/);
  assert.doesNotMatch(html, /\[Scheduled job/);
});
