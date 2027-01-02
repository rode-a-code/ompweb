import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test, { afterEach } from "node:test";
import React from "react";
const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react/pure.js");
import { renderToStaticMarkup } from "react-dom/server";

const { HeldMessageView, MessageView, SafeMarkdownBody, TaskResultPanel, isInterruptedMessage, areMessageViewPropsEqual, haveSameRelevantToolResults, isControlTap } = await import("./MessageView.tsx");
const { CodeBlock } = await import("./MermaidBlock.tsx");
const { buildSessionContext } = await import("../lib/session-reader.ts");
const { collectToolResults, splitTurns, planTurnSegments } = await import("../lib/chat-transcript-plan.ts");
afterEach(cleanup);

test("held messages name every delivery leg and only offer Delete before dispatch", () => {
  const base = { id: "held", mode: "prompt", message: "Keep this safe.", createdAt: Date.now(), local: false };
  for (const [state, label, actions, spinner] of [
    ["sending", "Sending…", false, true],
    ["waiting_host", "Waiting for Build box", true, false],
    ["held", "Server has it. Waiting to send", true, false],
    ["delivering", "Waiting for the agent", false, false],
    ["failed", "Not sent", true, false],
  ]) {
    const html = renderToStaticMarkup(React.createElement(HeldMessageView, { held: { ...base, state }, hostLabel: "Build box", onDelete() {} }));
    assert.ok(html.includes(label), state);
    assert.equal(html.includes("Delete this held message"), actions, state);
    assert.equal(html.includes("<select"), false, state);
    assert.equal(html.includes("activity-row-spinner"), spinner, state);
  }
});

test("a held job run shows its title, name, flags and plain prompt, never the bracketed header", () => {
  const header = `[Scheduled job "Nightly deploy", due 2027-01-02T08:00:00+01:00. Sent by omp-web, not typed by the user. Nobody is watching: decide small things yourself. End your last answer with one line: "Result: <one short sentence>", "No change: <one short sentence>" or "Failed: <one short sentence>".]`;
  const message = `${header}\n\nRun **the deploy**\nagain.`;
  const origin = { v: 1, kind: "job", sentAt: "2027-01-02T07:00:00.000Z", job: { id: "j1", runId: "r1", name: "Nightly deploy", dueAt: "2027-01-02T08:00:00+01:00", late: true } };
  const html = renderToStaticMarkup(React.createElement(HeldMessageView, {
    held: { id: "held-job", mode: "prompt", message, origin, createdAt: Date.now(), local: false, state: "held" },
    onDelete() {},
  }));
  assert.match(html, /Scheduled job/);
  assert.match(html, /Nightly deploy/);
  assert.match(html, /ran late/);
  assert.match(html, /lucide-calendar-clock/);
  assert.match(html, /Run \*\*the deploy\*\*/);
  assert.match(html, /again\./);
  assert.doesNotMatch(html, /<strong>the deploy<\/strong>/, "the prompt is plain text");
  assert.doesNotMatch(html, /\[Scheduled job/);
  const withoutPayload = renderToStaticMarkup(React.createElement(HeldMessageView, {
    held: { id: "held-job-2", mode: "prompt", message, origin: { v: 1, kind: "job", sentAt: "2027-01-02T07:00:00.000Z" }, createdAt: Date.now(), local: false, state: "held" },
  }));
  assert.match(withoutPayload, /Scheduled job/);
  assert.match(withoutPayload, /Run \*\*the deploy\*\*/);
  assert.doesNotMatch(withoutPayload, /ran late/);
  assert.doesNotMatch(withoutPayload, /\[Scheduled job/);
});

test("a held wake-up shows its title, set time and plain note, never the bracketed header", () => {
  const header = "[Wake-up you set for yourself on 2026-12-30 at 19:31, due 2026-12-30T23:50:00+01:00. Sent by omp-web, not typed by the user.]";
  const message = `${header}\n\nCheck **the deploy**\nagain.`;
  const setAt = new Date(2026, 11, 30, 19, 31).toISOString();
  const origin = { v: 1, kind: "wakeup", sentAt: "2026-12-30T18:31:00.000Z", wakeup: { id: "w1", dueAt: "2026-12-30T23:50:00+01:00", setAt } };
  const html = renderToStaticMarkup(React.createElement(HeldMessageView, {
    held: { id: "held-wake", mode: "prompt", message, origin, createdAt: Date.now(), local: false, state: "held" },
    onDelete() {},
  }));
  assert.match(html, /Wake-up/);
  assert.match(html, /set at 07:31 PM/);
  assert.match(html, /Check \*\*the deploy\*\*/);
  assert.match(html, /again\./);
  assert.doesNotMatch(html, /<strong>the deploy<\/strong>/, "the note is plain text");
  assert.doesNotMatch(html, /\[Wake-up you set/);
  const withoutPayload = renderToStaticMarkup(React.createElement(HeldMessageView, {
    held: { id: "held-wake-2", mode: "prompt", message, origin: { v: 1, kind: "wakeup", sentAt: "2026-12-30T18:31:00.000Z" }, createdAt: Date.now(), local: false, state: "held" },
  }));
  assert.match(withoutPayload, /Wake-up/);
  assert.match(withoutPayload, /Check \*\*the deploy\*\*/);
  assert.doesNotMatch(withoutPayload, /set at /);
  assert.doesNotMatch(withoutPayload, /\[Wake-up you set/);
});


test("only a failed held message offers Retry, and one that may have reached omp asks first", async () => {
  const base = { id: "held", mode: "prompt", message: "Again.", createdAt: Date.now(), local: false };
  for (const state of ["sending", "waiting_host", "held", "delivering"]) {
    assert.equal(renderToStaticMarkup(React.createElement(HeldMessageView, { held: { ...base, state }, onRetry() {} })).includes("Retry sending this message"), false, state);
  }
  const retried = [];
  const plain = render(React.createElement(HeldMessageView, { held: { ...base, state: "failed" }, onRetry: (id) => retried.push(id) }));
  await act(async () => { fireEvent.click(plain.getByRole("button", { name: "Retry sending this message" })); });
  assert.deepEqual(retried, ["held"]);
  assert.equal(plain.queryByRole("dialog"), null);
  plain.unmount();
  const uncertain = render(React.createElement(HeldMessageView, { held: { ...base, state: "failed", mayHaveBeenSent: true }, onRetry: (id) => retried.push(id) }));
  await act(async () => { fireEvent.click(uncertain.getByRole("button", { name: "Retry sending this message" })); });
  const dialog = await waitFor(() => uncertain.getByRole("dialog"));
  assert.match(dialog.textContent, /run it twice/);
  assert.deepEqual(retried, ["held"]);
  await act(async () => { fireEvent.click(uncertain.getAllByRole("button", { name: "Retry" }).at(-1)); });
  assert.deepEqual(retried, ["held", "held"]);
});

test("Delete confirmation never claims omp has not seen a message that may have been sent, nor cancellation", async () => {
  const base = { id: "held", mode: "prompt", message: "Keep this safe.", createdAt: Date.now(), local: false, state: "failed" };
  const dialogText = async (held) => {
    const view = render(React.createElement(HeldMessageView, { held, onDelete() {} }));
    await act(async () => { fireEvent.click(view.getByRole("button", { name: "Delete this held message" })); });
    const text = (await waitFor(() => view.getByRole("dialog"))).textContent;
    view.unmount();
    return text;
  };
  const uncertain = await dialogText({ ...base, mayHaveBeenSent: true });
  assert.match(uncertain, /may already have reached omp/);
  assert.match(uncertain, /cannot cancel or undo/);
  assert.doesNotMatch(uncertain, /has not reached|will not be sent/);
  for (const state of ["held", "failed"]) {
    const ordinary = await dialogText({ ...base, state });
    assert.match(ordinary, /Remove this held message from the outbox list\?/, state);
    assert.doesNotMatch(ordinary, /has not reached|never reached|will not send|will not be sent|cancel/, state);
  }
});

test("a held message has the same bubble as its saved copy from the first frame, so the swap moves nothing", () => {
  const bubble = (element) => {
    const view = document.createElement("div");
    view.innerHTML = renderToStaticMarkup(element);
    const body = view.querySelector(".message-user-body, [data-user-body]") ?? view;
    const toggle = [...view.querySelectorAll("button")].some((button) => /Show full input/.test(button.textContent));
    return { toggle, text: body.textContent.includes("line one") };
  };
  // Five lines are expected to fit the fold; a sixth, or the files line under five lines, does not.
  const five = "line one\nline two\nline three\nline four\nline five";
  for (const [message, toggle] of [
    ["line one", false],
    ["line one\nline two\nline three", false],
    [five, false],
    [`${five}\nline six`, true],
    [`line one ${"word ".repeat(30)}`, false],
    [`line one ${"word ".repeat(40)}`, true],
  ]) {
    const held = bubble(React.createElement(HeldMessageView, { held: { id: "h", mode: "prompt", message, createdAt: 1, local: true, state: "sending" } }));
    const saved = bubble(React.createElement(MessageView, { message: { role: "user", content: message, timestamp: 1 } }));
    assert.deepEqual(held, { toggle, text: true }, message.slice(0, 20));
    assert.deepEqual(saved, held, message.slice(0, 20));
  }
  const files = bubble(React.createElement(HeldMessageView, { held: { id: "h", mode: "prompt", message: "line one", uploads: ["u1"], createdAt: 1, local: true, state: "sending" } }));
  assert.equal(files.toggle, false, "the files line is the second of five lines");
  const full = bubble(React.createElement(HeldMessageView, { held: { id: "h", mode: "prompt", message: five, uploads: ["u1"], createdAt: 1, local: true, state: "sending" } }));
  assert.equal(full.toggle, true, "the files line is the sixth line, below the fold");
});

test("a picture's box has its final size before it loads; only an unknown size holds the full height", () => {
  const box = (image) => {
    const view = document.createElement("div");
    view.innerHTML = renderToStaticMarkup(React.createElement(MessageView, { message: { role: "user", content: [{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", ...image }], timestamp: 1 } }));
    const img = view.querySelector("img");
    return { width: img.style.width, ratio: img.style.aspectRatio, reserved: img.closest("div").style.height };
  };
  const url = `/api/media/${"a".repeat(64)}`;
  assert.deepEqual(box({ url, width: 800, height: 300 }), { width: "240px", ratio: "800 / 300", reserved: "" });
  assert.deepEqual(box({ url, width: 300, height: 1200 }), { width: "60px", ratio: "300 / 1200", reserved: "" }, "a tall one is limited by its height");
  assert.deepEqual(box({ url, width: 40, height: 20 }), { width: "40px", ratio: "40 / 20", reserved: "" }, "a small one is not enlarged");
  assert.equal(box({ url }).reserved, "240px");
});

test("a held message shows the worker's stage: connecting, a failed try with a countdown and Try now, then sending", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const start = Date.now();
  const base = { id: "held", mode: "prompt", message: "Stage me.", createdAt: start, local: true, state: "sending" };
  let retried = 0;
  const view = render(React.createElement(HeldMessageView, { held: { ...base, stage: { phase: "connecting", since: start, tries: 0 } }, onRetryNow: () => { retried += 1; } }));
  const line = () => view.container.textContent;
  assert.match(line(), /Connecting to the server…/);
  // Without a connection Try now tries at once; a connection that comes by itself takes it from here.
  act(() => fireEvent.click(view.getByRole("button", { name: "Try now" })));
  assert.equal(retried, 1);
  // After the first failed try: the reason, a countdown and Try now.
  act(() => view.rerender(React.createElement(HeldMessageView, { held: { ...base, stage: { phase: "waiting", since: start + 1000, tries: 1, reason: "offline", retryAt: start + 8000 } }, onRetryNow: () => { retried += 1; } })));
  assert.match(line(), /No connection\. Trying again in 8 s \(try 2\)/);
  assert.equal(view.getByRole("status").textContent, "No connection. Trying again", "the announcement holds still");
  act(() => t.mock.timers.tick(1000));
  assert.match(line(), /No connection\. Trying again in 7 s \(try 2\)/);
  assert.equal(view.getByRole("status").textContent, "No connection. Trying again", "the countdown is not re-announced");
  act(() => fireEvent.click(view.getByRole("button", { name: "Try now" })));
  assert.equal(retried, 2);
  // Try now sent the worker to try again: no connection yet, it is connecting once more, still with Try now.
  act(() => view.rerender(React.createElement(HeldMessageView, { held: { ...base, stage: { phase: "connecting", since: start + 2000, tries: 1, reason: "offline" } }, onRetryNow: () => { retried += 1; } })));
  assert.match(line(), /Connecting to the server \(try 2\)…/);
  act(() => fireEvent.click(view.getByRole("button", { name: "Try now" })));
  assert.equal(retried, 3);
  // The request is out, then the server has it, then the agent gets it: no Try now while it is on its way.
  act(() => view.rerender(React.createElement(HeldMessageView, { held: { ...base, stage: { phase: "sending", since: start + 3000, tries: 1, reason: "offline" } }, onRetryNow: () => { retried += 1; } })));
  assert.match(line(), /Sending…/);
  assert.equal(view.queryByRole("button", { name: "Try now" }), null);
  act(() => view.rerender(React.createElement(HeldMessageView, { held: { ...base, state: "held" }, onRetryNow: () => { retried += 1; } })));
  assert.match(line(), /Server has it\. Waiting to send/);
  assert.equal(view.queryByRole("button", { name: "Try now" }), null);
  act(() => view.rerender(React.createElement(HeldMessageView, { held: { ...base, state: "delivering" } })));
  assert.match(line(), /Waiting for the agent/);
  view.unmount();
});

test("a held message names the reason of a refused or failed try and never hides a may-have-been-sent warning", () => {
  const now = Date.now();
  const base = { id: "held", mode: "prompt", message: "Try me.", createdAt: now, local: true, state: "sending" };
  const label = (held) => renderToStaticMarkup(React.createElement(HeldMessageView, { held }));
  assert.match(label({ ...base, stage: { phase: "waiting", since: now, tries: 1, reason: "signedOut", retryAt: now + 500 } }), /Sign in again\. Trying again in 1 s/);
  assert.match(label({ ...base, stage: { phase: "waiting", since: now, tries: 1, reason: "busy", retryAt: now + 8000 } }), /The server is busy\. Trying again in 8 s/);
  assert.match(label({ ...base, stage: { phase: "waiting", since: now, tries: 1, reason: "timeout", retryAt: now + 8000 } }), /No answer from the server\. Trying again in 8 s/);
  const failed = label({ ...base, state: "failed", error: "Too large", stage: { phase: "failed", since: now, tries: 2, reason: "busy" } });
  assert.match(failed, /Not sent: Too large · 2 earlier tries failed: The server is busy/);
  assert.match(label({ ...base, state: "failed", error: "Too large", stage: { phase: "failed", since: now, tries: 1, reason: "signedOut" } }), /1 earlier try failed: Sign in again/);
  const uncertain = label({ ...base, state: "failed", mayHaveBeenSent: true, stage: { phase: "failed", since: now, tries: 1, reason: "timeout" } });
  assert.match(uncertain, /Not sent: it may have been sent; check the transcript/);
  assert.match(uncertain, /No answer from the server/);
});

test("pictures in a held message show how many and their size, with progress only when the wire acks it", () => {
  const now = Date.now();
  const images = Array.from({ length: 2 }, () => ({ mimeType: "image/png", data: "A".repeat(4 * 300_000) }));
  const base = { id: "held", mode: "prompt", message: "Look.", images, createdAt: now, local: true, state: "sending" };
  const label = (held) => renderToStaticMarkup(React.createElement(HeldMessageView, { held }));
  assert.match(label(base), /Uploading 2 images, 1\.8 MB/);
  const partial = label({ ...base, stage: { phase: "sending", since: now, tries: 0, acked: 900_000, bytes: 2_700_000 } });
  assert.ok(partial.includes("Uploading 2 images, 600 KB of 1.8 MB"));
  assert.match(partial, /role="status"[^>]*>Uploading 2 images, 1\.8 MB</, "progress is not announced with every ack");
  assert.match(label({ ...base, stage: { phase: "sending", since: now, tries: 0, acked: 2_700_000, bytes: 2_700_000 } }), /Uploading 2 images, 1\.8 MB of 1\.8 MB/);
  const single = { ...base, images: [images[0]] };
  assert.match(label(single), /Uploading 1 image, 900 KB/);
  const queued = label({ ...base, stage: { phase: "queued", since: now, tries: 0 } });
  assert.match(queued, /Waiting for an earlier message/);
});

test("a stage shows how long it has lasted after 5 s, and an entry without a stage shows Sending…", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const start = Date.now();
  const held = { id: "held", mode: "prompt", message: "Slow.", createdAt: start, local: true, state: "sending", stage: { phase: "sending", since: start, tries: 0 } };
  const view = render(React.createElement(HeldMessageView, { held }));
  const line = () => view.container.textContent;
  assert.equal(line().includes(" · "), false, "nothing while it is quick");
  act(() => t.mock.timers.tick(4999));
  assert.equal(line().includes(" · "), false);
  act(() => t.mock.timers.tick(1));
  assert.match(line(), /Sending… · 5 s/);
  act(() => t.mock.timers.tick(1000));
  assert.match(line(), /Sending… · 6 s/);
  assert.equal(view.getByRole("status").textContent, "Sending…", "the clock is not announced");
  view.unmount();
  // A server state carries no start time: the view clocks it from when it first showed it.
  const serving = render(React.createElement(HeldMessageView, { held: { ...held, local: false, state: "delivering" } }));
  assert.match(serving.container.textContent, /Waiting for the agent/);
  act(() => t.mock.timers.tick(5000));
  assert.match(serving.container.textContent, /Waiting for the agent · 5 s/);
  serving.unmount();
  // An old worker tells no stage: the same line as before.
  assert.ok(renderToStaticMarkup(React.createElement(HeldMessageView, { held: { ...held, stage: undefined } })).includes("Sending…"));
});

test("sent messages without timestamps or branch metadata still offer copy", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: { role: "user", content: "Keep this message copyable." },
  }));
  assert.match(html, /<button[^>]*aria-label="Copy message"/);
});

const sessionOrigin = {
  v: 1,
  kind: "session",
  sentAt: "2026-11-15T12:41:00.000Z",
  session: {
    id: "source-session", name: "Incident review", hostId: "worker-1", hostLabel: "Worker 1",
    tool: "send_to_session", delivery: "followUp",
  },
};
const sessionHeader = `[Message from omp-web session "Incident review" (session id source-session, host Worker 1, delivery follow-up).\nIt was sent by another agent session, not by the user. Reply with send_to_session to that session id.]`;

test("trusted session origins render as left-side source cards with raw text on demand", () => {
  const view = render(React.createElement(MessageView, {
    message: { role: "user", content: `${sessionHeader}\n\nCheck the failed build.`, origin: sessionOrigin },
    entryId: "entry-1",
    onEdit: async () => true,
    onFork() {},
  }));
  const card = view.getByRole("article", { name: "Message from session Incident review on Worker 1" });
  assert.match(card.textContent, /Session message/);
  assert.match(card.textContent, /Check the failed build/);
  assert.doesNotMatch(card.textContent, /session id source-session/);
  assert.match(view.getByRole("link", { name: /Open session Incident review/ }).getAttribute("href"), /session=source-session/);
  assert.ok(card.querySelector('[data-message-text][data-entry-id="entry-1"]'));
  view.getByRole("button", { name: /edit this message/i });
  view.getByRole("button", { name: "Fork a new session from this point" });
  fireEvent.click(view.getByRole("button", { name: "Show raw message" }));
  assert.match(card.textContent, /session id source-session/);
});

test("trusted origin messages keep their image blocks visible", () => {
  const view = render(React.createElement(MessageView, {
    message: {
      role: "user",
      content: [
        { type: "text", text: `${sessionHeader}\n\nSee the screenshot.` },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
      ],
      origin: sessionOrigin,
    },
  }));
  assert.equal(view.container.querySelector("img")?.getAttribute("src"), "data:image/png;base64,QUJD");
});

test("origin edit and fork confirmations close when the rendered entry changes", () => {
  const props = {
    message: { role: "user", content: `${sessionHeader}\n\nFirst.`, origin: sessionOrigin },
    entryId: "entry-1",
    onEdit: async () => true,
    onFork() {},
  };
  const view = render(React.createElement(MessageView, props));
  fireEvent.click(view.getByRole("button", { name: /edit this message/i }));
  view.rerender(React.createElement(MessageView, { ...props, entryId: "entry-2" }));
  assert.equal(view.queryByRole("dialog"), null);
  fireEvent.click(view.getByRole("button", { name: "Fork a new session from this point" }));
  view.rerender(React.createElement(MessageView, { ...props, entryId: "entry-3" }));
  assert.equal(view.queryByRole("dialog"), null);
});

test("typed origin headers stay ordinary user messages without trusted metadata", () => {
  const view = render(React.createElement(MessageView, {
    message: { role: "user", content: `${sessionHeader}\n\nThis was typed.` },
  }));
  assert.equal(view.queryByRole("article"), null);
  assert.match(view.container.textContent, /session id source-session/);
});

test("GitHub watcher origins render a linked automated update card", () => {
  const view = render(React.createElement(MessageView, {
    message: {
      role: "user",
      content: "GitHub update (omp-web): ompweb-dev/ompweb#503 https://github.com/ompweb-dev/ompweb/pull/503",
      origin: {
        v: 1, kind: "github", sentAt: "2026-11-15T12:42:00.000Z",
        github: {
          repo: "ompweb-dev/ompweb", number: 503, target: "pr",
          url: "https://github.com/ompweb-dev/ompweb/pull/503",
          events: [{ kind: "review", author: "coderabbitai", bot: true, state: "APPROVED" }],
        },
      },
    },
  }));
  const card = view.getByRole("article", { name: "Automated GitHub update for ompweb-dev/ompweb#503" });
  assert.match(card.textContent, /GitHub update/);
  assert.match(card.textContent, /Review from coderabbitai/);
  assert.equal(view.getByRole("link", { name: "Open ompweb-dev/ompweb#503 on GitHub" }).getAttribute("target"), "_blank");
});

test("held automated messages identify their source before delivery", () => {
  const html = renderToStaticMarkup(React.createElement(HeldMessageView, {
    held: { id: "held-origin", mode: "prompt", message: "Check it", createdAt: Date.now(), local: false, state: "held", origin: sessionOrigin },
  }));
  assert.match(html, /From .*Incident review/);
});

test("cross-session tool rows link the named target and show every delivery state", () => {
  const targetSession = { id: "target-uuid", name: "Deploy", hostId: "worker", hostLabel: "Worker 1", cwd: "/srv/app" };
  const cases = [
    ["Accepted", { accepted: true, targetSessionId: "target-uuid", targetSessionName: "Deploy", targetSession, delivery: "followUp", waited: false }],
    ["Response received", { accepted: true, targetSessionId: "target-uuid", targetSessionName: "Deploy", targetSession, delivery: "followUp", waited: true, responseText: "Done" }],
    ["Declined", { accepted: false, declined: true, targetSessionId: "target-uuid", targetSessionName: "Deploy", targetSession, delivery: "followUp", waited: false }],
  ];
  for (const [state, payload] of cases) {
    const result = { role: "toolResult", toolCallId: "send-1", content: [{ type: "text", text: JSON.stringify(payload) }] };
    const view = render(React.createElement(MessageView, {
      message: {
        role: "assistant", model: "m", provider: "p",
        content: [{ type: "toolCall", toolCallId: "send-1", toolName: "send_to_session", input: { sessionId: "target-uuid", message: "Run checks", delivery: "followUp" } }],
      },
      toolResults: new Map([["send-1", result]]),
    }));
    assert.match(view.container.textContent, new RegExp(state));
    assert.match(view.getByRole("link", { name: "Open session Deploy on Worker 1" }).getAttribute("href"), /session=target-uuid/);
    view.unmount();
  }
  const failed = render(React.createElement(MessageView, {
    message: {
      role: "assistant", model: "m", provider: "p",
      content: [{ type: "toolCall", toolCallId: "send-1", toolName: "send_to_session", input: { sessionId: "target-uuid", message: "Run checks" } }],
    },
    toolResults: new Map([["send-1", { role: "toolResult", toolCallId: "send-1", isError: true, content: [{ type: "text", text: "boom" }] }]]),
  }));
  assert.match(failed.container.textContent, /Failed/);
  failed.unmount();
});

test("a pending cross-session tool row resolves and links its current target name", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => String(input).startsWith("/api/hosts")
    ? Response.json({ hosts: [{ id: "worker", label: "Worker 1" }] })
    : Response.json({ sessions: [{ id: "target-uuid", name: "Deploy", hostId: "worker", cwd: "/srv/app", created: "2026-11-15T12:41:00.000Z" }] });
  try {
    const view = render(React.createElement(MessageView, {
      message: {
        role: "assistant", model: "m", provider: "p",
        content: [{ type: "toolCall", toolCallId: "send-1", toolName: "send_to_session", input: { sessionId: "target-uuid", message: "Run checks" } }],
      },
    }));
    assert.match(view.container.textContent, /Sending/);
    await waitFor(() => view.getByRole("link", { name: "Open session Deploy on Worker 1" }));
    view.unmount();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// Plain Copy needs the browser's layout-aware innerText (not implemented by
// jsdom). Verify code gutters, math, tables, images and spacing in Chromium;
// do not substitute textContent and claim equivalent coverage here.
test("message Markdown copy preserves source, excludes activity, and confirms success in Strict Mode", async (t) => {
  let clipboard = "";
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text) => { clipboard = text; } },
  });
  t.after(() => {
    delete navigator.clipboard;
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete window.matchMedia;
  });
  const source = "# Heading\n\n**Bold** and [link](https://example.com)\n\n```js\n  code();\n```";
  const messages = [
    { role: "user", content: source },
    { role: "assistant", content: [
      { type: "text", text: source },
      { type: "thinking", thinking: "Do not copy thinking" },
      { type: "toolCall", toolCallId: "copy-tool", toolName: "read", input: { path: "not copied" } },
      { type: "text", text: "## Conclusion\n\nDone." },
    ] },
  ];
  for (const message of messages) {
    const view = render(React.createElement(React.StrictMode, null, React.createElement(MessageView, { message })));
    const button = view.getByRole("button", { name: "Copy as Markdown" });
    await act(async () => { fireEvent.click(button); });
    assert.equal(clipboard, message.role === "user" ? source : `${source}\n\n## Conclusion\n\nDone.`);
    // The click handler's copy chain (clipboard write -> setCopied) resolves on a
    // microtask that can land AFTER act's flush under load, leaving the "Copied"
    // label uncommitted when this line reads the DOM. waitFor lets React commit
    // instead of racing the scheduler (flaked under parallel suite load).
    await waitFor(() => assert.equal(button.textContent, "Copied"));
    view.unmount();
  }
});

test("plain Copy keeps full oversized message source instead of the reveal control", async (t) => {
  let clipboard = "";
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text) => { clipboard = text; } },
  });
  t.after(() => { delete navigator.clipboard; });
  const source = "# Keep the full raw source\n\n".repeat(5000);
  for (const message of [
    { role: "user", content: source },
    { role: "assistant", content: [
      { type: "thinking", thinking: "Do not copy thinking" },
      { type: "text", text: source },
    ] },
  ]) {
    const view = render(React.createElement(MessageView, { message }));
    await act(async () => { fireEvent.click(view.getByRole("button", { name: "Copy message" })); });
    assert.equal(clipboard, source);
    view.unmount();
  }
});

/** Layout stub for a fold test: the folded text (`chat-user-bubble-fold`) overflows, an unfolded one fits, and a
 * capped bubble (pictures, a header) overflows. The observers are kept so a test can fire them like a browser
 * would. Returns them and the restore function. */
function stubFoldLayout() {
  const observers = [];
  const originalResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe() {}
    disconnect() {}
  };
  const proto = window.HTMLElement.prototype;
  const scrollHeight = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
  const clientHeight = Object.getOwnPropertyDescriptor(proto, "clientHeight");
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get() { return 1000; } });
  Object.defineProperty(proto, "clientHeight", {
    configurable: true,
    get() { return this.classList.contains("chat-user-bubble-fold") || this.style.maxHeight === "300px" ? 300 : 1000; },
  });
  const restore = () => {
    globalThis.ResizeObserver = originalResizeObserver;
    for (const [name, descriptor] of [["scrollHeight", scrollHeight], ["clientHeight", clientHeight]]) {
      if (descriptor) Object.defineProperty(proto, name, descriptor);
      else delete proto[name];
    }
  };
  return { observers, restore };
}

test("expanded oversized user message can be collapsed again", (t) => {
  const { observers, restore } = stubFoldLayout();
  t.after(restore);
  const view = render(React.createElement(MessageView, { message: { role: "user", content: "long\n\n".repeat(200) } }));
  const resize = () => act(() => { for (const observer of observers) observer.callback([]); });
  resize(); // A browser reports once right after observe().
  fireEvent.click(view.getByRole("button", { name: "Show full input" }));
  resize();
  const toggle = view.getByRole("button", { name: "Collapse input" });
  toggle.focus();
  fireEvent.click(toggle);
  // Before re-measuring, the same toggle must stay mounted and focused.
  assert.equal(document.activeElement, toggle);
  resize();
  assert.equal(view.getByRole("button", { name: "Show full input" }), toggle);
  assert.equal(document.activeElement, toggle);
});

test("a text-only user message folds inside the bubble at five lines, and the clamp goes with the toggle", (t) => {
  const { restore } = stubFoldLayout();
  t.after(restore);
  // The estimate says five lines fit; the measured layout says they do not: the toggle is there from the first frame.
  const view = render(React.createElement(MessageView, { message: { role: "user", content: "one\n-two\n-three\n-four\n-five", timestamp: 1 } }));
  assert.ok(view.getByRole("button", { name: "Show full input" }), "measured overflow shows the toggle");
  const fold = view.container.querySelector(".chat-user-bubble-fold");
  assert.ok(fold?.querySelector("[data-message-text]"), "the text folds inside the bubble");
  const bubble = view.container.querySelector(".chat-user-bubble");
  assert.equal(bubble.style.maxHeight, "none", "no cap on the bubble itself");
  assert.equal(bubble.style.overflowY, "visible", "nothing scrolls inside the bubble");
  assert.equal(bubble.getAttribute("data-overflow"), "true");
  fireEvent.click(view.getByRole("button", { name: "Show full input" }));
  assert.equal(view.container.querySelector(".chat-user-bubble-fold"), null, "unfolded: no clamp");
  assert.equal(bubble.getAttribute("data-overflow"), null);
  fireEvent.click(view.getByRole("button", { name: "Collapse input" }));
  assert.ok(view.container.querySelector(".chat-user-bubble-fold"));
});

test("a jump that scrolls the folded text to a hidden line unfolds the message and resets the fold's scroll", (t) => {
  const { restore } = stubFoldLayout();
  t.after(restore);
  const view = render(React.createElement(MessageView, { message: { role: "user", content: "one\n-two\n-three\n-four\n-five\n-six", timestamp: 1 } }));
  const fold = view.container.querySelector(".chat-user-bubble-fold");
  assert.ok(fold);
  // A search jump or the browser's find scrolls the overflow: hidden box to a line the fold hides.
  Object.defineProperty(fold, "scrollTop", { value: 48, writable: true, configurable: true });
  fireEvent.scroll(fold);
  assert.equal(view.container.querySelector(".chat-user-bubble-fold"), null, "the message is whole again");
  assert.equal(view.getByRole("button", { name: "Collapse input" }).getAttribute("aria-expanded"), "true");
  assert.equal(fold.scrollTop, 0, "the fold's scroll is reset");
});

test("a compaction entry is one row until tapped, and its summary Markdown is built only once opened", () => {
  const view = render(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "compaction",
      display: true,
      timestamp: Date.UTC(2026, 0, 2, 9, 30),
      content: "## Summary\n\n- Did A\n- Did B",
      details: { tokensBefore: 120000, tokensAfter: 30000, method: "summarize" },
    },
  }));
  const row = view.getByRole("button", { name: /Conversation compacted/ });
  assert.equal(row.getAttribute("aria-expanded"), "false");
  assert.equal(row.getAttribute("aria-controls"), null, "closed: nothing to control yet");
  assert.match(row.textContent, /summarize/);
  assert.match(row.textContent, /120k → 30k tokens/);
  assert.equal(view.container.querySelector(".markdown-compaction-message"), null, "no summary Markdown before the first opening");
  assert.equal(view.queryByText(/Did A/), null);

  fireEvent.click(row);
  assert.equal(row.getAttribute("aria-expanded"), "true");
  const body = document.getElementById(row.getAttribute("aria-controls"));
  assert.ok(body, "the control names the opened body");
  assert.equal(body.getAttribute("data-selection-scope"), "message");
  assert.ok(body.querySelector(".markdown-compaction-message"));
  assert.match(body.textContent, /Did A/);
  assert.match(body.textContent, /compact(ed)? into the following summary/);

  fireEvent.click(row);
  assert.equal(row.getAttribute("aria-expanded"), "false");
  assert.equal(view.container.querySelector(".markdown-compaction-message"), null);
});

test("expanded tool inputs follow streaming arguments without toggling output", () => {
  const code = "print('first')\nprint('complete')";
  const editInput = { path: "/tmp/example.ts", patch: "-old\n+new", options: { dryRun: false } };
  const toolResults = new Map([["edit-call", {
    role: "toolResult", toolCallId: "edit-call", content: [{ type: "text", text: "Edit complete" }],
  }]]);
  const props = (input) => ({
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    toolResults,
    message: {
      role: "assistant", model: "test", provider: "test",
      content: [
        { type: "toolCall", toolCallId: "eval-call", toolName: "eval", input: { language: "py", code: input } },
        { type: "toolCall", toolCallId: "edit-call", toolName: "edit", input: editInput },
      ],
    },
  });
  const { container, rerender } = render(React.createElement(MessageView, props("print('first')")));
  // With collapse off, each tool call is its own already-open row.
  const rowTriggers = () => [...container.querySelectorAll("button.activity-row-trigger")];
  assert.equal(rowTriggers().length, 2);
  const toggles = (label) => [...container.querySelectorAll("button.tool-call-input-toggle")]
    .filter((button) => (button.textContent ?? "").includes(label));
  const inputPanels = () => [...container.querySelectorAll("div.tool-call-input")];
  const pres = (panel) => [...panel.querySelectorAll("pre")];
  assert.equal(toggles("Show full input").length, 2);
  assert.ok(inputPanels().every((panel) => panel.hidden));
  for (const toggle of toggles("Show full input")) fireEvent.click(toggle);
  assert.equal(pres(inputPanels()[0])[1].textContent, "print('first')");
  assert.equal(pres(inputPanels()[1])[1].textContent, editInput.patch);
  assert.deepEqual(JSON.parse(pres(inputPanels()[1])[2].textContent ?? ""), editInput.options);
  rerender(React.createElement(MessageView, props(code)));
  assert.equal(pres(inputPanels()[0])[1].textContent, code);
  const output = () => [...container.querySelectorAll('pre[data-tool-output="true"]')].map((node) => node.textContent);
  assert.deepEqual(output(), ["Edit complete"]);
  for (const toggle of toggles("Collapse input")) fireEvent.click(toggle);
  assert.ok(inputPanels().every((panel) => panel.hidden));
  assert.deepEqual(output(), ["Edit complete"]);
});

test("large message content avoids the markdown pipeline until requested", () => {
  const largeMessage = "x".repeat(100_001);
  const html = renderToStaticMarkup(React.createElement(SafeMarkdownBody, null, largeMessage));

  assert.match(html, /Large message \(100 KB\)/);
  assert.doesNotMatch(html, /markdown-body/);
});

test("streaming code blocks avoid syntax-highlighter line markup", () => {
  const html = renderToStaticMarkup(React.createElement(CodeBlock, {
    code: "const value = 1;",
    lang: "ts",
    isStreaming: true,
  }));

  assert.match(html, /const value = 1;/);
  assert.doesNotMatch(html, /linenumber/);
});

test("MCP mount notices stay out of the transcript", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "xdev-mount-notice",
      content: "The xd:// device inventory changed.",
      display: false,
    },
  }));

  assert.equal(html, "");
});

test("streaming tool calls start collapsed when the interface preference is enabled", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: true,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "foo.ts" } }],
    },
  }));

  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /<pre/);
});

test("expanded tool calls show the compact command header", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "foo.ts" } }],
    },
  }));

  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /tool-call-details/);
  assert.match(html, /\$<\/span><code>read foo\.ts<\/code>/);
});

test("read paths with an internal URL scheme are not file links", () => {
  const render = (path) => renderToStaticMarkup(React.createElement(MessageView, {
    onOpenFile() {},
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path } }],
    },
  }));

  for (const path of ["history://ScoutAgent", "proc://Job1", " local://notes.md", "ftp://example.com/a.ts", "javascript://x%0Aalert(1)", "file:///etc/passwd"]) {
    assert.doesNotMatch(render(path), /activity-file-link|role="link"/, path);
  }
  assert.match(render("src/foo.ts:10"), /activity-file-link/);
});

test("tool-row file links keep Windows drive paths and colon filenames intact", () => {
  const cases = [
    // Drive-letter colon is not a line suffix: splitting on ":" opened "C".
    ["C:\\Users\\me\\proj\\src\\file.ts", "C:\\Users\\me\\proj\\src\\file.ts"],
    ["C:/Users/me/proj/src/file.ts:42", "C:/Users/me/proj/src/file.ts"],
    ["C:/Users/me/proj/src/file.ts:42-50", "C:/Users/me/proj/src/file.ts"],
    ["src/my:file.txt", "src/my:file.txt"],
    // A :start-end range used to reach onOpenFile verbatim and open a
    // "Not found" tab named `file.rs:290-300` (#584).
    ["crates/audigma-configurator/tests/live.rs:290-300", "crates/audigma-configurator/tests/live.rs"],
    ["src/foo.ts:10:5", "src/foo.ts"],
  ];
  for (const [path, expected] of cases) {
    const openedFiles = [];
    const { container } = render(React.createElement(MessageView, {
      onOpenFile(file) { openedFiles.push(file); },
      message: {
        role: "assistant",
        content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path } }],
      },
    }));
    // File links render as a clickable span (role="button"), unlike web URLs.
    fireEvent.click(container.querySelector(".activity-file-link"));
    assert.deepEqual(openedFiles, [expected], path);
    cleanup();
  }
});

test("write and edit rows open the literal path without stripping a range suffix", () => {
  // A write/edit path is the file the tool wrote, not a read selector: a
  // colon filename such as `report:2024-01` must reach onOpenFile unchanged.
  for (const toolName of ["write", "edit"]) {
    const openedFiles = [];
    const { container } = render(React.createElement(MessageView, {
      onOpenFile(file) { openedFiles.push(file); },
      message: {
        role: "assistant",
        content: [{ type: "toolCall", toolCallId: "call-1", toolName, input: { path: "src/report:2024-01" } }],
      },
    }));
    fireEvent.click(container.querySelector(".activity-file-link"));
    assert.deepEqual(openedFiles, ["src/report:2024-01"], toolName);
    cleanup();
  }
});

test("read paths with a web URL open the fetched page in a new tab without toggling the row", () => {
  const opened = [];
  const originalOpen = window.open;
  window.open = (...args) => { opened.push(args.join(" ")); return null; };
  const openedFiles = [];
  try {
    const cases = [
      [" https://example.com/docs", "https://example.com/docs _blank noopener,noreferrer"],
      ["HTTPS://Example.com/a:raw", "https://example.com/a _blank noopener,noreferrer"],
      ["https://example.com:8080/a.md:10-20", "https://example.com:8080/a.md _blank noopener,noreferrer"],
    ];
    for (const [path, expected] of cases) {
      opened.length = 0;
      const { container, getByRole } = render(React.createElement(MessageView, {
        onOpenFile(file) { openedFiles.push(file); },
        message: {
          role: "assistant",
          content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path } }],
        },
      }));
      const trigger = container.querySelector("[aria-expanded]");
      const expanded = trigger.getAttribute("aria-expanded");
      fireEvent.click(getByRole("link"));
      fireEvent.keyDown(getByRole("link"), { key: "Enter" });
      assert.deepEqual(opened, [expected, expected], path);
      assert.equal(trigger.getAttribute("aria-expanded"), expanded, path);
      cleanup();
    }
  } finally {
    window.open = originalOpen;
  }
  assert.deepEqual(openedFiles, []);
});

test("ask tool previews question prompts instead of object coercion", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: true,
    message: {
      role: "assistant",
      content: [{
        type: "toolCall",
        toolCallId: "call-ask",
        toolName: "ask",
        input: {
          questions: [
            { header: "Color", question: "Which color do you prefer?", options: [{ label: "Blue" }], multiSelect: false },
            { header: "Features", question: "Which features should be enabled?", options: [{ label: "Search" }], multiSelect: true },
          ],
        },
      }],
    },
  }));

  assert.match(html, /Color: Which color do you prefer\?/);
  assert.match(html, /Features: Which features should be enabled\?/);
  assert.doesNotMatch(html, /\[object Object\]/);
});

test("expanded read output uses compact terminal text without line gutters", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "foo.ts" } }],
    },
    toolResults: new Map([[
      "call-1",
      { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "1: const value = 1;\\n2: return value;" }] },
    ]]),
  }));

  assert.match(html, /data-tool-output="true"/);
  assert.match(html, /const value = 1;/);
  assert.doesNotMatch(html, /1: const value/);
});

test("tool operations render as compact timeline rows", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      timestamp: 1000,
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "bash", input: { command: "npm test" } }],
    },
    toolResults: new Map([[
      "call-1",
      { role: "toolResult", toolCallId: "call-1", content: [], timestamp: 3000 },
    ]]),
  }));

  assert.match(html, /data-activity-operation="true"/);
  assert.match(html, /activity-row-indicator/);
  assert.match(html, /activity-row-duration/);
  assert.doesNotMatch(html, /border-radius:7px/);
});
test("task tool results render a per-subagent summary panel", () => {
  const html = renderToStaticMarkup(React.createElement(TaskResultPanel, {
    details: {
      totalDurationMs: 360000,
      async: { state: "completed", jobId: "Scout", type: "task" },
      results: [
        { id: "Scout", agent: "scout", task: "Map the surface", exitCode: 0, tokens: 999000, cost: 1.25, durationMs: 360000, resolvedModel: "provider/gpt-5.6:medium" },
        { id: "Worker", agent: "worker", task: "Write the code", exitCode: 1, error: "Test failed", tokens: 500 },
      ],
    },
  }));

  assert.match(html, /Subagents/);
  assert.match(html, /Map the surface/);
  assert.match(html, /Write the code/);
  assert.match(html, />Scout</);
  // A long job ID is capped to a share of the row so the task text keeps visible width.
  assert.match(html, /<span title="Scout" style="[^"]*max-width:min\(200px, 40%\)/);
  assert.match(html, /aria-label="Worker \(worker\): /);
  assert.match(html, /2 subagents/);
  assert.match(html, /999k tok/);
  assert.match(html, /gpt-5.6/);
  assert.match(html, /\u23a4|⤴/);
});

test("task panel renders nothing without task details", () => {
  assert.equal(renderToStaticMarkup(React.createElement(TaskResultPanel, { details: undefined })), "");
  assert.equal(renderToStaticMarkup(React.createElement(TaskResultPanel, { details: { patch: "p" } })), "");
});

test("async-only task details render the job as one started row", () => {
  const html = renderToStaticMarkup(React.createElement(TaskResultPanel, {
    details: { async: { state: "running", jobId: "AsyncAudit", type: "task" } },
  }));
  assert.match(html, /1 subagent/);
  assert.match(html, /AsyncAudit/);
  assert.doesNotMatch(html, /0 subagents/);
});

test("irc:incoming custom messages title with the sender name", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "irc:incoming",
      content: "<irc>\nIncoming IRC message from agent `AuditUiComponents`:\n\nPlease review the current tree.\nThanks.",
      display: true,
    },
  }));
  assert.match(html, /AuditUiComponents/);
  assert.doesNotMatch(html, /irc:incoming/);
  assert.match(html, /Please review the current tree/);
  assert.doesNotMatch(html, /Incoming IRC message from agent/);
});

test("hub send renders as an IRC row with the steered message", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-hub-1", toolName: "hub", input: { op: "send", to: "VisualFix", message: "Please ensure the readout path is fixed.\nThanks." } }],
    },
    toolResults: new Map([[
      "call-hub-1",
      {
        role: "toolResult",
        toolCallId: "call-hub-1",
        toolName: "hub",
        content: [{ type: "text", text: "Delivered to 1 peer(s):\n- VisualFix: injected" }],
        details: { op: "send", to: ["VisualFix"], receipts: [{ to: "VisualFix", outcome: "injected" }] },
      },
    ]]),
  }));

  assert.match(html, /IRC → VisualFix injected/);
  assert.match(html, /Please ensure the readout path is fixed/);
  assert.doesNotMatch(html, /Delivered to 1 peer/);
});

test("hub jobs renders the waiting roster instead of raw markdown", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-hub-2", toolName: "hub", input: { op: "jobs" } }],
    },
    toolResults: new Map([[
      "call-hub-2",
      {
        role: "toolResult",
        toolCallId: "call-hub-2",
        toolName: "hub",
        content: [{ type: "text", text: "## Still Running (2)\n\n- `VisualFix` [task]" }],
        details: {
          op: "jobs",
          jobs: [
            { id: "VisualFix", type: "task", status: "running", label: "VisualFix", durationMs: 1890000 },
            { id: "VisualTrace", type: "task", status: "running", label: "VisualTrace", durationMs: 1890000 },
          ],
        },
      },
    ]]),
  }));

  assert.match(html, /waiting on 2 jobs/);
  assert.match(html, /VisualTrace/);
  assert.match(html, /31m30s/);
  assert.doesNotMatch(html, /Still Running/);
});

test("hub jobs without structured details keeps the raw result", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-hub-3", toolName: "hub", input: { op: "jobs" } }],
    },
    toolResults: new Map([[
      "call-hub-3",
      {
        role: "toolResult",
        toolCallId: "call-hub-3",
        toolName: "hub",
        content: [{ type: "text", text: "## Still Running (1)" }],
      },
    ]]),
  }));

  assert.match(html, /Still Running/);
});

test("advisor custom messages use the localized advisor label", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: { role: "custom", customType: "advisor", content: "Consider handling the edge case.", display: true },
  }));
  assert.match(html, /Advisor/);
  assert.match(html, /Consider handling the edge case/);
  assert.doesNotMatch(html, /customType/);
});

test("async-result notices start collapsed to their first line and expand to the exact line layout", () => {
  const view = render(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "async-result",
      content: "<system-notice>\nBackground job bg_1 has completed. Resume your work using the result below.\n/root/repo\n---\nWall time: 0.16 seconds\n</system-notice>",
      display: true,
    },
  }));
  assert.equal(view.container.querySelector("pre"), null);
  assert.match(view.container.textContent, /Background job bg_1 has completed\. Resume your work using the result below\. …/);
  assert.doesNotMatch(view.container.textContent, /Wall time/);

  fireEvent.click(view.getByRole("button", { expanded: false }));
  const pre = view.container.querySelector("pre");
  assert.equal(pre.textContent, "Background job bg_1 has completed. Resume your work using the result below.\n/root/repo\n---\nWall time: 0.16 seconds");
  assert.match(pre.getAttribute("style"), /white-space: pre;/);
  assert.doesNotMatch(view.container.innerHTML, /system-notice|<h2/);
});

test("late LSP diagnostic notices expand to their exact line layout", () => {
  const view = render(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "lsp-late-diagnostic",
      content: "<system-notice>\nLate LSP diagnostics arrived after the edit returned:\n/repo/a.py — 0 error(s), 1 warning(s)\n/repo/a.py:8:1 [warning] [Ruff] Import block is un-sorted or un-formatted\n\nhelp: Organize imports (I001)\n</system-notice>",
      display: true,
    },
  }));
  fireEvent.click(view.getByRole("button", { expanded: false }));
  assert.equal(
    view.container.querySelector("pre").textContent,
    "Late LSP diagnostics arrived after the edit returned:\n/repo/a.py — 0 error(s), 1 warning(s)\n/repo/a.py:8:1 [warning] [Ruff] Import block is un-sorted or un-formatted\n\nhelp: Organize imports (I001)",
  );
  assert.doesNotMatch(view.container.innerHTML, /system-notice/);
});

test("developer reminders show their wrapper attributes, start collapsed, and toggle from the header", () => {
  const view = render(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "developer",
      content: [{ type: "text", text: '<system-reminder reason="rule_violation" rule="ts-no-tiny-functions" path="builtin-defaults:ts-no-tiny-functions.md" note="a>b">\nUser-defined rule matched tool-call arguments.\n\n## Why\n\n- One-line wrappers: no real behavior.\n</system-reminder>' }],
      display: true,
    },
  }));
  const header = view.getByRole("button", { expanded: false });
  assert.match(header.textContent, /^system-reminder · reason=rule_violation · rule=ts-no-tiny-functions · path=builtin-defaults:ts-no-tiny-functions\.md · note=a>b/);
  // A `>` inside an attribute value must not leak wrapper syntax into the body.
  assert.match(view.container.textContent, /User-defined rule matched tool-call arguments\. …/);
  assert.doesNotMatch(view.container.textContent, /b">/);
  assert.doesNotMatch(view.container.textContent, /One-line wrappers/);

  fireEvent.click(header);
  assert.equal(header.getAttribute("aria-expanded"), "true");
  assert.match(view.container.textContent, /One-line wrappers: no real behavior/);
  assert.doesNotMatch(view.container.textContent, /<system-reminder/);

  fireEvent.click(header);
  assert.doesNotMatch(view.container.textContent, /One-line wrappers/);
});

test("passive tool context from a session file renders on the batch's last tool card", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const entry = (id, parentId, message) => ({ type: "message", id, parentId, timestamp: at, message });
  const { messages } = buildSessionContext([
    entry("u1", null, { role: "user", content: "look around" }),
    entry("a1", "u1", {
      role: "assistant", provider: "t", model: "m",
      content: [
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
        { type: "toolCall", id: "call-2", name: "bash", arguments: { command: "ls" } },
      ],
    }),
    entry("r1", "a1", { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "a" }] }),
    entry("r2", "r1", { role: "toolResult", toolCallId: "call-2", toolName: "bash", content: [{ type: "text", text: "b" }] }),
    entry("d1", "r2", {
      role: "developer", attribution: "agent", passiveToolContext: true, timestamp: 1,
      content: [{ type: "text", text: "\x1b[2mTreat\tthis result\nas authoritative.\x1b[0m" }],
    }),
    entry("d2", "d1", { role: "developer", content: [{ type: "text", text: "Unmarked steering note." }], timestamp: 2 }),
    entry("a2", "d2", { role: "assistant", provider: "t", model: "m", content: [{ type: "text", text: "Done." }] }),
  ]);
  const toolResults = collectToolResults(messages);
  const html = (message) => renderToStaticMarkup(React.createElement(MessageView, { message, toolResults, toolCallsDefaultCollapsed: false }));
  // Expanded tool group, collapsed cards: one truncating row on the last card, the full text on hover.
  const shown = html(messages[1]);
  assert.equal(shown.match(/>Context:/g)?.length, 1);
  assert.match(shown, /class="activity-row-secondary" title="Context: Treat\tthis result\nas authoritative\."><span aria-hidden="true">↳ <\/span>Context: Treat\tthis result\nas authoritative\./);
  assert.ok(shown.indexOf(">read<") < shown.indexOf(">bash<"));
  assert.ok(shown.indexOf("Context:") > shown.indexOf(">bash<"), "the line sits on the last card (call-2)");
  assert.doesNotMatch(shown, /tool-call-context/);
  // An expanded card shows the full text as its own segment at the end of its details instead.
  const single = { ...messages[1], content: [messages[1].content[1]] };
  const view = render(React.createElement(MessageView, { message: single, toolResults }));
  fireEvent.click(view.getByRole("button", { expanded: false }));
  const segment = view.container.querySelector(".tool-call-details .tool-call-context");
  assert.equal(segment?.textContent, "↳ Context: Treat\tthis result\nas authoritative.");
  assert.equal(view.container.querySelector(".activity-row-secondary[title]"), null, "no truncated row while expanded");
  // A harness wrapper shows as a label, titled like a developer message, never as raw tag text.
  const wrapped = new Map(toolResults);
  wrapped.set("call-2", { ...toolResults.get("call-2"), passiveContext: '<system-reminder reason="rule_violation" rule="ts-set-map">\nUse a Record.\n</system-reminder>' });
  const labeled = renderToStaticMarkup(React.createElement(MessageView, { message: single, toolResults: wrapped }));
  assert.match(labeled, /↳ <\/span>Context \(system-reminder · reason=rule_violation · rule=ts-set-map\): Use a Record\.<\/div>/);
  assert.doesNotMatch(labeled, /&lt;/);
  // The length cap can cut the closing tag; the opening tag still never leaks, and empty values drop out.
  wrapped.set("call-2", { ...toolResults.get("call-2"), passiveContext: '<system-reminder reason="" rule="ts-set-map">\nUse a Rec' });
  const cut = renderToStaticMarkup(React.createElement(MessageView, { message: single, toolResults: wrapped }));
  assert.match(cut, /↳ <\/span>Context \(system-reminder · rule=ts-set-map\): Use a Rec<\/div>/);
  assert.doesNotMatch(cut, /&lt;|reason=/);
  // Expanded, the wrapper becomes a nested card: its title as the header, the body below.
  wrapped.set("call-2", { ...toolResults.get("call-2"), passiveContext: '<system-reminder source="example">\nMANDATORY: run `example query`.\n</system-reminder>' });
  const card = render(React.createElement(MessageView, { message: single, toolResults: wrapped }));
  fireEvent.click(card.getAllByRole("button", { expanded: false }).at(-1));
  const nested = card.container.querySelector(".tool-call-details .tool-call-context-card");
  assert.equal(nested?.querySelector(".tool-call-context-title")?.textContent, "↳ system-reminder · source=example");
  assert.equal(nested?.querySelector(".tool-call-context-body")?.textContent, "MANDATORY: run `example query`.");
  // The marked message is no row of its own; the unmarked one still is.
  assert.equal(messages[4].customType, "passive-tool-context");
  assert.equal(html(messages[4]), "");
  assert.equal(messages[5].customType, "developer");
  assert.equal(messages[5].display, true);
  assert.match(html(messages[5]), /Unmarked steering note\./);
  assert.deepEqual(
    planTurnSegments(messages, splitTurns(messages)[0]).map((segment) => segment.kind === "text" ? "text" : segment.pieces.map((piece) => piece.index)),
    [[1, 5], "text"],
  );
});

test("a deferred thinking block rendered from a block subset loads its source block", async (t) => {
  const requested = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    return new Response(JSON.stringify({ thinking: "loaded" }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const view = render(React.createElement(MessageView, {
    message: { role: "assistant", provider: "t", model: "m", content: [{ type: "thinking", thinking: "", deferred: true }] },
    sessionId: "s1",
    entryId: "e1",
    sourceBlockIndices: [2],
  }));
  await act(async () => { fireEvent.click(view.container.querySelector(".activity-row-trigger")); });
  assert.equal(requested.length, 1);
  assert.match(requested[0], /\/entries\/e1\/thinking\?blockIndex=2$/);
});

test("expanding a deferred tool result fetches the full body once and reuses the cache after remount", async (t) => {
  const requested = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    return new Response(JSON.stringify({ result: { content: [{ type: "text", text: "FULL RESULT TEXT" }] } }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const message = { role: "assistant", provider: "t", model: "m", content: [{ type: "toolCall", toolCallId: "call-defer-1", toolName: "bash", input: { command: "echo hi" } }] };
  const toolResults = new Map([["call-defer-1", { role: "toolResult", toolCallId: "call-defer-1", toolName: "bash", content: [{ type: "text", text: "PREFIX", deferred: true }] }]]);
  const props = { message, toolResults, sessionId: "s-defer-1", entryId: "e-defer-1" };
  const view = render(React.createElement(MessageView, props));
  assert.equal(view.container.querySelector(".tool-call-details"), null);
  fireEvent.click(view.container.querySelector(".activity-row-trigger"));
  await waitFor(() => assert.match(view.container.textContent, /FULL RESULT TEXT/));
  assert.equal(requested.length, 1);
  assert.match(requested[0], /\/api\/sessions\/s-defer-1\/tool-results\/call-defer-1$/);
  assert.equal(view.container.textContent.includes("PREFIX"), false, "the cut prefix is never shown once expanded");
  view.unmount();

  const again = render(React.createElement(MessageView, props));
  fireEvent.click(again.container.querySelector(".activity-row-trigger"));
  await waitFor(() => assert.match(again.container.textContent, /FULL RESULT TEXT/));
  assert.equal(requested.length, 1, "a fresh mount reuses the bounded module cache");
});

test("a failed deferred tool body load shows Retry and accepts a second attempt", async (t) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return new Response("failed", { status: 500 });
    return new Response(JSON.stringify({ result: { content: [{ type: "text", text: "RECOVERED BODY" }] } }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const message = { role: "assistant", provider: "t", model: "m", content: [{ type: "toolCall", toolCallId: "call-defer-2", toolName: "bash", input: { command: "echo hi" } }] };
  const toolResults = new Map([["call-defer-2", { role: "toolResult", toolCallId: "call-defer-2", toolName: "bash", content: [{ type: "text", text: "PREFIX", deferred: true }] }]]);
  const view = render(React.createElement(MessageView, { message, toolResults, sessionId: "s-defer-2", entryId: "e-defer-2" }));
  fireEvent.click(view.container.querySelector(".activity-row-trigger"));
  await waitFor(() => assert.match(view.container.textContent, /Could not load the full tool output/));
  fireEvent.click(view.getByRole("button", { name: "Try again" }));
  await waitFor(() => assert.match(view.container.textContent, /RECOVERED BODY/));
  assert.equal(calls, 2);
});

test("a deferred tool input loads in full when Show full input is opened", async (t) => {
  const requested = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    return new Response(JSON.stringify({ input: { path: "/tmp/a.ts", newText: "FULL NEW TEXT" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const message = {
    role: "assistant", provider: "t", model: "m",
    content: [{ type: "toolCall", toolCallId: "call-defer-3", toolName: "edit", input: { path: "/tmp/a.ts", newText: "CUT" }, deferredInput: true }],
  };
  const toolResults = new Map([["call-defer-3", { role: "toolResult", toolCallId: "call-defer-3", toolName: "edit", content: [{ type: "text", text: "ok" }] }]]);
  const view = render(React.createElement(MessageView, { message, toolResults, sessionId: "s-defer-3", entryId: "e-defer-3" }));
  fireEvent.click(view.container.querySelector(".activity-row-trigger"));
  assert.equal(requested.length, 0, "a short path command needs no full input to open the row");
  fireEvent.click(view.getByRole("button", { name: "Show full input" }));
  await waitFor(() => assert.match(view.container.textContent, /FULL NEW TEXT/));
  assert.equal(requested.length, 1);
  assert.match(requested[0], /tool-body\?toolCallId=call-defer-3$/);
});

test("a deferred details diff loads the full result before rendering the diff", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    result: {
      content: [{ type: "text", text: "edit ok" }],
      details: { patch: "--- a\n+++ b\n@@ -1 +1 @@\n-old\n+full diff line\n" },
    },
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  t.after(() => { globalThis.fetch = originalFetch; });
  const message = { role: "assistant", provider: "t", model: "m", content: [{ type: "toolCall", toolCallId: "call-defer-4", toolName: "edit", input: { path: "/tmp/a.ts" } }] };
  const toolResults = new Map([["call-defer-4", {
    role: "toolResult", toolCallId: "call-defer-4", toolName: "edit",
    content: [{ type: "text", text: "edit ok" }], details: { patch: "cut-prefix" }, deferredDetails: true,
  }]]);
  const view = render(React.createElement(MessageView, { message, toolResults, sessionId: "s-defer-4", entryId: "e-defer-4" }));
  fireEvent.click(view.container.querySelector(".activity-row-trigger"));
  await waitFor(() => assert.match(view.container.textContent, /full diff line/));
  assert.equal(view.container.textContent.includes("cut-prefix"), false);
});

test("a live row replaced by its saved deferred result stays open and keeps its full text", async (t) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error("live full text needs no fetch"); };
  t.after(() => { globalThis.fetch = originalFetch; });
  const message = { role: "assistant", provider: "t", model: "m", content: [{ type: "toolCall", toolCallId: "call-defer-5", toolName: "bash", input: { command: "echo hi" } }] };
  const live = new Map([["call-defer-5", { role: "toolResult", toolCallId: "call-defer-5", toolName: "bash", content: [{ type: "text", text: "LIVE FULL OUTPUT" }] }]]);
  const view = render(React.createElement(MessageView, { message, toolResults: live, isStreaming: true, sessionId: "s-defer-5", entryId: "e-defer-5", toolCallsDefaultCollapsed: false }));
  assert.ok(view.container.querySelector(".tool-call-details"), "a live running row opens");
  const deferred = new Map([["call-defer-5", {
    role: "toolResult", toolCallId: "call-defer-5", toolName: "bash",
    content: [{ type: "text", text: "CUT", deferred: true }], deferredDetails: true,
  }]]);
  view.rerender(React.createElement(MessageView, { message, toolResults: deferred, isStreaming: false, sessionId: "s-defer-5", entryId: "e-defer-5", toolCallsDefaultCollapsed: false }));
  await waitFor(() => assert.match(view.container.textContent, /LIVE FULL OUTPUT/));
  assert.ok(view.container.querySelector(".tool-call-details"), "the row stays open");
  assert.equal(calls, 0);
});

test("a deferred task result loads the full result and shows its subagent panel", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    result: {
      content: [{ type: "text", text: "FULL TASK REPORT" }],
      details: { results: [{ id: "sa-1", agent: "task", status: "completed", tokens: 10, cost: 0.1 }] },
    },
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  t.after(() => { globalThis.fetch = originalFetch; });
  const message = { role: "assistant", provider: "t", model: "m", content: [{ type: "toolCall", toolCallId: "call-defer-6", toolName: "task", input: { task: "work" } }] };
  const toolResults = new Map([["call-defer-6", {
    role: "toolResult", toolCallId: "call-defer-6", toolName: "task",
    content: [{ type: "text", text: "CUT", deferred: true }],
    details: { results: [{ id: "sa-1", agent: "task", status: "completed", tokens: 10 }] },
  }]]);
  const view = render(React.createElement(MessageView, { message, toolResults, sessionId: "s-defer-6", entryId: "e-defer-6" }));
  fireEvent.click(view.container.querySelector(".activity-row-trigger"));
  await waitFor(() => assert.match(view.container.textContent, /FULL TASK REPORT/));
  assert.match(view.container.textContent, /sa-1/);
});

test("a failed tool input fetch keeps the result and the cut input visible with Retry", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("missing", { status: 500 });
  t.after(() => { globalThis.fetch = originalFetch; });
  const message = {
    role: "assistant", provider: "t", model: "m",
    content: [{ type: "toolCall", toolCallId: "call-defer-7", toolName: "edit", input: { path: "/tmp/a.ts", newText: "CUT INPUT" }, deferredInput: true }],
  };
  const toolResults = new Map([["call-defer-7", { role: "toolResult", toolCallId: "call-defer-7", toolName: "edit", content: [{ type: "text", text: "RESULT STAYS VISIBLE" }] }]]);
  const view = render(React.createElement(MessageView, { message, toolResults, sessionId: "s-defer-7", entryId: "e-defer-7" }));
  fireEvent.click(view.container.querySelector(".activity-row-trigger"));
  await waitFor(() => assert.match(view.container.textContent, /RESULT STAYS VISIBLE/));
  fireEvent.click(view.getByRole("button", { name: "Show full input" }));
  await waitFor(() => assert.match(view.container.textContent, /Could not load the full tool output/));
  assert.match(view.container.textContent, /RESULT STAYS VISIBLE/, "the result is not hidden by the failed input load");
  assert.match(view.container.textContent, /CUT INPUT/, "the cut input stays visible beside Retry");
  assert.ok(view.getByRole("button", { name: "Try again" }));
});

test("a failed tool result fetch keeps the command and the cut result visible with Retry", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("missing", { status: 500 });
  t.after(() => { globalThis.fetch = originalFetch; });
  const message = { role: "assistant", provider: "t", model: "m", content: [{ type: "toolCall", toolCallId: "call-defer-8", toolName: "bash", input: { command: "echo hi" } }] };
  const toolResults = new Map([["call-defer-8", { role: "toolResult", toolCallId: "call-defer-8", toolName: "bash", content: [{ type: "text", text: "CUT RESULT PREFIX", deferred: true }] }]]);
  const view = render(React.createElement(MessageView, { message, toolResults, sessionId: "s-defer-8", entryId: "e-defer-8" }));
  fireEvent.click(view.container.querySelector(".activity-row-trigger"));
  await waitFor(() => assert.match(view.container.textContent, /Could not load the full tool output/));
  assert.match(view.container.textContent, /echo hi/, "the command is not hidden by the failed result load");
  assert.match(view.container.textContent, /CUT RESULT PREFIX/, "the cut result stays visible beside Retry");
  assert.ok(view.getByRole("button", { name: "Try again" }));
});

test("a streaming tool input is not remembered as full when its saved deferred copy arrives", async (t) => {
  const requested = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    return new Response(JSON.stringify({ input: { path: "/tmp/a.ts", newText: "FULL NEW TEXT" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const message = (input, deferredInput) => ({
    role: "assistant", provider: "t", model: "m",
    content: [{ type: "toolCall", toolCallId: "call-defer-9", toolName: "edit", input, ...(deferredInput ? { deferredInput: true } : {}) }],
  });
  const props = { toolResults: new Map(), sessionId: "s-defer-9", entryId: "e-defer-9", toolCallsDefaultCollapsed: false };
  const view = render(React.createElement(MessageView, { ...props, message: message({ path: "/tmp/a.ts", newText: "PARTIAL" }, false), isStreaming: true }));
  assert.ok(view.container.querySelector(".tool-call-details"), "the streaming row is open");
  view.rerender(React.createElement(MessageView, { ...props, message: message({ path: "/tmp/a.ts", newText: "CUT" }, true), isStreaming: false }));
  fireEvent.click(view.getByRole("button", { name: "Show full input" }));
  await waitFor(() => assert.match(view.container.textContent, /FULL NEW TEXT/));
  assert.equal(requested.length, 1, "the incomplete streaming input is not reused as the full body");
  assert.match(requested[0], /tool-body\?toolCallId=call-defer-9$/);
});

test("thinking blocks stay collapsed by default and open with the expand preference", async () => {
  const message = {
    role: "assistant",
    provider: "t",
    model: "m",
    content: [{ type: "thinking", thinking: "weighing the options" }, { type: "text", text: "Answer" }],
  };
  const html = (props) => renderToStaticMarkup(React.createElement(MessageView, { message, ...props }));
  // Default (off): unchanged behavior — the reasoning text is not rendered.
  assert.doesNotMatch(html({}), /weighing the options/);
  assert.doesNotMatch(html({ expandThinkingByDefault: false }), /weighing the options/);
  // On: the block is open on mount, so reading reasoning needs no clicks.
  assert.match(html({ expandThinkingByDefault: true }), /weighing the options/);
  // The same initial state covers a streaming block on purpose (see ThinkingBlock):
  // the reasoning the preference is meant to expose is the one being written.
  assert.match(html({ expandThinkingByDefault: true, isStreaming: true }), /weighing the options/);
});

test("the model label hides on activity-only rows but stays on a row that also carries reply text", () => {
  const html = (content) => renderToStaticMarkup(React.createElement(MessageView, {
    message: { role: "assistant", provider: "t", model: "label-model", content },
    modelNames: { "t:label-model": "Label Model" },
  }));
  const labelShown = (markup) => /display:flex[^>]*><span>Label Model<\/span>/.test(markup);
  assert.equal(labelShown(html([{ type: "thinking", thinking: "plan" }])), false);
  // Unfolded thinking rides in the reply's segment; the reply keeps its attribution.
  assert.equal(labelShown(html([{ type: "thinking", thinking: "plan" }, { type: "text", text: "Answer" }])), true);
  assert.equal(labelShown(html([{ type: "text", text: "Answer" }])), true);
});

test("an earlier reply of a turn can drop a repeated model label and defer its action bar without losing either", () => {
  const html = (props) => renderToStaticMarkup(React.createElement(MessageView, {
    message: { role: "assistant", provider: "t", model: "label-model", content: [{ type: "text", text: "Answer" }] },
    modelNames: { "t:label-model": "Label Model" },
    ...props,
  }));
  const labelShown = (markup) => /display:flex[^>]*><span>Label Model<\/span>/.test(markup);
  assert.equal(labelShown(html({ hideModelLabel: true })), false);
  assert.equal(labelShown(html({})), true);
  // A reply that is not its turn's last marks its bar as waiting (globals.css shows it on hover, keyboard focus
  // or a tap); the bar and every action in it stay in the markup.
  const waiting = html({ revealActions: true, entryId: "e1", forkEntryId: "u1", onFork: () => {} });
  assert.match(waiting, /data-actions="demand"/);
  assert.match(waiting, /class="message-assistant-footer"/);
  assert.match(waiting, /aria-label="Copy message"/);
  assert.match(waiting, /aria-label="Fork a new session from this point"/);
  assert.doesNotMatch(html({}), /data-actions=/);
});

test("a tap opens a waiting action bar where there is no hover; a press on the bar leaves it, a mouse click opens nothing", async (t) => {
  let coarse = true;
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = (query) => ({ matches: coarse && query === "(hover: none), (pointer: coarse)", media: query, addEventListener() {}, removeEventListener() {} });
  t.after(() => {
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete window.matchMedia;
  });
  const view = render(React.createElement(MessageView, {
    message: { role: "assistant", provider: "t", model: "m", content: [{ type: "text", text: "Tap here" }] },
    revealActions: true,
  }));
  const reply = view.container.querySelector(".chat-message");
  assert.equal(reply.dataset.actions, "demand");
  await act(async () => { fireEvent.click(view.getByText("Tap here")); });
  assert.equal(reply.dataset.actions, "open");
  await act(async () => { fireEvent.click(reply.querySelector(".message-assistant-footer")); });
  assert.equal(reply.dataset.actions, "open", "a press inside the bar must not close it under the finger");
  await act(async () => { fireEvent.click(view.getByText("Tap here")); });
  assert.equal(reply.dataset.actions, "demand", "a second tap folds it away again");
  coarse = false;
  await act(async () => { fireEvent.click(view.getByText("Tap here")); });
  assert.equal(reply.dataset.actions, "demand", "with a hover, resting the pointer shows the bar; a click changes nothing");
});

/** Stubs the touch-only media the waiting action bar checks; a touch has no hover to reveal it on. */
function stubTouchOnly(t) {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = (query) => ({ matches: query === "(hover: none), (pointer: coarse)", media: query, addEventListener() {}, removeEventListener() {} });
  t.after(() => {
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete window.matchMedia;
  });
}

test("a tap on a control inside a waiting reply never toggles its action bar", async (t) => {
  stubTouchOnly(t);
  const text = [
    "Read [the docs](docs/guide.md) or run this:",
    "",
    "<details><summary>More detail</summary>Hidden body</details>",
    "",
    "- [x] Done",
    "",
    "```js",
    "const answer = 42;",
    "```",
  ].join("\n");
  const view = render(React.createElement(MessageView, {
    message: {
      role: "assistant",
      provider: "t",
      model: "m",
      content: [{ type: "text", text }, { type: "toolCall", toolCallId: "c1", toolName: "read", input: { path: "src/app.ts" } }],
    },
    cwd: "/work",
    onOpenFile() {},
    revealActions: true,
  }));
  const reply = view.container.querySelector(".chat-message");
  const controls = [
    ["link", () => view.getByRole("link", { name: "the docs" })],
    ["summary", () => view.container.querySelector("summary")],
    ["checkbox", () => view.container.querySelector("input[type='checkbox']")],
    ["code copy button", () => view.container.querySelector(".markdown-code-action")],
    ["tool row toggle", () => view.container.querySelector(".activity-row-trigger")],
    ["file link row", () => view.container.querySelector(".activity-file-link")],
  ];
  for (const [name, find] of controls) {
    const control = find();
    assert.ok(control, `${name} renders`);
    let seen = 0;
    const count = () => { seen += 1; };
    reply.addEventListener("click", count);
    await act(async () => { fireEvent.click(control); });
    reply.removeEventListener("click", count);
    assert.equal(seen, 1, `the tap on the ${name} reaches the comment`);
    assert.equal(reply.dataset.actions, "demand", `a tap on the ${name} leaves the bar alone`);
  }
  // The reply's own text still toggles it.
  await act(async () => { fireEvent.click(view.getByText(/run this/)); });
  assert.equal(reply.dataset.actions, "open");
});

test("a tap that dismisses a text selection, or ends one it made, leaves a waiting action bar alone", async (t) => {
  stubTouchOnly(t);
  const view = render(React.createElement(MessageView, {
    message: { role: "assistant", provider: "t", model: "m", content: [{ type: "text", text: "Keep this line in mind." }] },
    revealActions: true,
  }));
  const reply = view.container.querySelector(".chat-message");
  const line = view.getByText("Keep this line in mind.");
  const selection = window.getSelection();
  const selectLine = () => {
    selection.removeAllRanges();
    const range = document.createRange();
    range.selectNodeContents(line);
    selection.addRange(range);
  };
  // A tap dismisses the selection it started on: the browser clears it as the tap lands, before `click`.
  selectLine();
  assert.equal(selection.isCollapsed, false);
  fireEvent.pointerDown(reply);
  selection.removeAllRanges();
  await act(async () => { fireEvent.click(reply); });
  assert.equal(reply.dataset.actions, "demand", "the tap dismissed a selection");
  // A drag that selects text and ends in a click on the same line.
  fireEvent.pointerDown(reply);
  selectLine();
  await act(async () => { fireEvent.click(reply); });
  assert.equal(reply.dataset.actions, "demand", "the tap ended a selection it made");
  // A plain tap opens the bar.
  selection.removeAllRanges();
  fireEvent.pointerDown(reply);
  await act(async () => { fireEvent.click(reply); });
  assert.equal(reply.dataset.actions, "open");
});

test("a tap is a control tap for links, form fields, disclosures, widget roles and focusable rows, and for nothing else", () => {
  const message = document.createElement("div");
  const make = (tag, attrs = {}) => {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    return node;
  };
  const wrapped = (child) => {
    const paragraph = make("p");
    paragraph.append(child);
    message.append(paragraph);
    return child;
  };
  const button = make("button");
  const buttonIcon = make("span");
  button.append(buttonIcon);
  message.append(button);
  assert.equal(isControlTap(buttonIcon, message), true, "an icon inside a button");
  const controls = [
    ["link", make("a", { href: "#" })],
    ["input", make("input")],
    ["select", make("select")],
    ["textarea", make("textarea")],
    ["label", make("label")],
    ["summary", make("summary")],
    ["details", make("details")],
    ["role=button", make("div", { role: "button" })],
    ["role=link", make("div", { role: "link" })],
    ["role=checkbox", make("span", { role: "checkbox" })],
    ["role=slider", make("div", { role: "slider" })],
    ["focusable row", make("div", { tabindex: "0" })],
    ["action bar", make("div", { class: "message-assistant-footer" })],
  ];
  for (const [name, control] of controls) {
    wrapped(control);
    assert.equal(isControlTap(control, message), true, name);
  }
  const text = document.createTextNode("plain words");
  message.append(text);
  assert.equal(isControlTap(text, message), false, "a tap on the text itself");
  assert.equal(isControlTap(message, message), false, "the comment's own box");
  const group = wrapped(make("div", { role: "group" }));
  group.append(document.createTextNode("grouped"));
  assert.equal(isControlTap(group, message), false, "a non-control role");
});

test("an expanded thinking block collapses and re-expands by hand", async () => {
  const message = {
    role: "assistant",
    provider: "t",
    model: "m",
    content: [{ type: "thinking", thinking: "weighing the options" }],
  };
  const view = render(React.createElement(MessageView, { message, expandThinkingByDefault: true }));
  const output = () => view.container.querySelector(".thinking-output")?.textContent;
  assert.equal(output(), "weighing the options");
  const trigger = view.container.querySelector(".activity-row-trigger");
  await act(async () => { fireEvent.click(trigger); });
  assert.equal(output(), undefined);
  await act(async () => { fireEvent.click(trigger); });
  assert.equal(output(), "weighing the options");
});

test("a deferred thinking block auto-expanded by the preference loads its source block", async (t) => {
  const requested = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    return new Response(JSON.stringify({ thinking: "loaded" }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  // Ids of their own: loadThinkingContent caches per (session, entry, block),
  // and the click test above already loaded s1/e1 block 2 in this process.
  const view = render(React.createElement(MessageView, {
    message: { role: "assistant", provider: "t", model: "m", content: [{ type: "thinking", thinking: "", deferred: true }] },
    sessionId: "s2",
    entryId: "e2",
    sourceBlockIndices: [3],
    expandThinkingByDefault: true,
  }));
  await waitFor(() => assert.equal(view.container.querySelector(".thinking-output")?.textContent, "loaded"));
  assert.equal(requested.length, 1);
  assert.match(requested[0], /\/entries\/e2\/thinking\?blockIndex=3$/);
});

test("a running tool call shows a spinner instead of the no-result marker", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "bash", input: { command: "long-job" } }],
    },
    toolResults: new Map([[
      "call-1",
      { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [], partial: true },
    ]]),
  }));

  assert.match(html, /activity-row-spinner/);
  assert.doesNotMatch(html, /lucide-check/);
  assert.doesNotMatch(html, /lucide-circle-slash/);
});

test("a running tool with no output yet says so instead of reporting no output", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "bash", input: { command: "long-job" } }],
    },
    toolResults: new Map([[
      "call-1",
      { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [], partial: true },
    ]]),
  }));

  assert.match(html, /data-tool-running="true"/);
  assert.doesNotMatch(html, /No output/);
});

test("a running tool streams its output before the result is committed", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "bash", input: { command: "long-job" } }],
    },
    toolResults: new Map([[
      "call-1",
      { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "line-1\nline-2" }], partial: true },
    ]]),
  }));

  assert.match(html, /data-tool-output="true"/);
  assert.match(html, /line-1/);
  assert.match(html, /line-2/);
  assert.doesNotMatch(html, /data-tool-running="true"/);
});

test("a committed tool result replaces the running affordances", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "bash", input: { command: "long-job" } }],
    },
    toolResults: new Map([[
      "call-1",
      { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "done" }], timestamp: 3000 },
    ]]),
  }));

  assert.doesNotMatch(html, /activity-row-spinner/);
  assert.doesNotMatch(html, /data-tool-running="true"/);
  assert.match(html, /lucide-check/);
});

test("expanded edit results with a patch render the split diff view", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "edit", input: { path: "demo.ts" } }],
    },
    toolResults: new Map([[
      "call-1",
      {
        role: "toolResult",
        toolCallId: "call-1",
        content: [{ type: "text", text: "Patch applied" }],
        details: {
          patch: "--- a/demo.ts\n+++ b/demo.ts\n@@ -1,1 +1,2 @@\n const keep = true;\n-dropped const gone = 1;\n+added const here = 2;",
        },
      },
    ]]),
  }));

  // Split diff grid (before/after columns) instead of the raw output <pre>.
  assert.match(html, /grid-template-columns:minmax\(0, ?1fr\) minmax\(0, ?1fr\)/);
  assert.match(html, /added const here = 2;/);
  assert.match(html, /dropped const gone = 1;/);
  assert.doesNotMatch(html, /<pre/);
});

test("parallel tool calls each render as their own row, never a merged group", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    toolCallsDefaultCollapsed: true,
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "a.ts" } },
        { type: "toolCall", toolCallId: "call-2", toolName: "read", input: { path: "b.ts" } },
        { type: "toolCall", toolCallId: "call-3", toolName: "grep", input: { pattern: "test" } },
      ],
    },
  }));

  assert.equal(html.match(/class="activity-row-trigger"/g)?.length, 3);
  for (const target of ["a.ts", "b.ts", "test"]) assert.match(html, new RegExp(target));
});

test("todo tool calls render clean status badge with action and task name", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", toolCallId: "call-1", toolName: "todo", input: { op: "done", task: "Build redesigned component" } },
      ],
    },
  }));

  assert.match(html, /tool-call-todo-badge/);
  assert.match(html, /Completed/);
  assert.match(html, /Build redesigned component/);
});

test("isInterruptedMessage identifies user interruptions accurately", () => {
  assert.equal(isInterruptedMessage("Interrupted by user"), true);
  assert.equal(isInterruptedMessage("interrupted by user"), true);
  assert.equal(isInterruptedMessage("Interrupted"), true);
  assert.equal(isInterruptedMessage("Request aborted"), true);
  assert.equal(isInterruptedMessage("Aborted"), true);
  assert.equal(isInterruptedMessage(null, "aborted"), true);
  assert.equal(isInterruptedMessage("Generation stopped by user"), true);
  assert.equal(isInterruptedMessage("429 Too Many Requests"), false);
  assert.equal(isInterruptedMessage("Provider connection failed"), false);
  assert.equal(isInterruptedMessage(null), false);
});

test("interrupted assistant message renders user-friendly status badge without responseError prefix", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      errorMessage: "Interrupted by user",
      content: [],
    },
  }));

  assert.match(html, /role="status"/);
  assert.match(html, /Generation interrupted/);
  assert.doesNotMatch(html, /messageView\.responseError/);
  assert.doesNotMatch(html, /Response error/);
  assert.doesNotMatch(html, /role="alert"/);
});

test("actual error assistant message renders alert badge without responseError prefix", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      errorMessage: "429 Too Many Requests: Rate limit exceeded",
      content: [],
    },
  }));

  assert.match(html, /role="alert"/);
  assert.match(html, /429 Too Many Requests: Rate limit exceeded/);
  assert.doesNotMatch(html, /messageView\.responseError/);
  assert.doesNotMatch(html, /Response error:/);
});

test("interrupted message with partial content renders content before interrupted badge", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    toolCallsDefaultCollapsed: false,
    message: {
      role: "assistant",
      errorMessage: "Interrupted by user",
      content: [
        { type: "text", text: "Partial generated response text" },
      ],
    },
  }));

  const contentIdx = html.indexOf("Partial generated response text");
  const statusIdx = html.indexOf("Generation interrupted");
  assert.ok(contentIdx !== -1, "partial content must be rendered");
  assert.ok(statusIdx !== -1, "status badge must be rendered");
  assert.ok(contentIdx < statusIdx, "content must precede the interrupted status badge");
});

const FORK_LABEL = "Fork a new session from this point";

test("agent replies offer copy and fork at their resolved target", async (t) => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  t.after(() => {
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete window.matchMedia;
  });
  const forked = [];
  const props = {
    message: { role: "assistant", model: "test", provider: "test", content: [{ type: "text", text: "Done." }] },
    entryId: "assistant-1",
    // Resolved by resolveForkTargets: the newest reply falls back to its own
    // turn's prompt with edit-and-resend.
    forkEntryId: "user-1",
    forkEditsPrompt: true,
    onFork: (entryId, editPrompt) => forked.push([entryId, editPrompt]),
  };
  const view = render(React.createElement(MessageView, props));
  assert.ok(view.getByRole("button", { name: "Copy message" }));
  await act(async () => { fireEvent.click(view.getByRole("button", { name: FORK_LABEL })); });
  assert.deepEqual(forked, [], "the fork button only asks for confirmation");
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Cancel" })); });
  assert.deepEqual(forked, []);
  await act(async () => { fireEvent.click(view.getByRole("button", { name: FORK_LABEL })); });
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Fork" })); });
  assert.deepEqual(forked, [["user-1", true]]);

  await act(async () => { fireEvent.click(view.getByRole("button", { name: FORK_LABEL })); });
  view.rerender(React.createElement(MessageView, { ...props, forkDisabled: true }));
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Fork" })); });
  assert.deepEqual(forked, [["user-1", true]], "a row blocked while the dialog was open does not fork");
  view.unmount();
});

test("agent replies without text still offer the new-session action", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant", model: "test", provider: "test",
      content: [{ type: "toolCall", toolCallId: "tool-1", toolName: "read", input: { path: "a.ts" } }],
    },
    entryId: "assistant-2",
    forkEntryId: "user-1",
    onFork: () => {},
  }));
  assert.doesNotMatch(html, /aria-label="Copy message"/);
  assert.match(html, new RegExp(`aria-label="${FORK_LABEL}"`));
});

test("a streaming reply and an unforkable row keep no fork action", () => {
  const reply = { role: "assistant", model: "test", provider: "test", content: [{ type: "text", text: "Streaming" }] };
  const streaming = renderToStaticMarkup(React.createElement(MessageView, {
    message: reply, entryId: "assistant-3", forkEntryId: "user-1", onFork: () => {}, isStreaming: true,
  }));
  assert.doesNotMatch(streaming, new RegExp(`aria-label="${FORK_LABEL}"`));
  assert.doesNotMatch(streaming, /aria-label="Copy message"/);
  assert.doesNotMatch(streaming, /aria-label="Read aloud"/);

  const noTarget = renderToStaticMarkup(React.createElement(MessageView, {
    message: reply, entryId: "assistant-4", onFork: () => {},
  }));
  assert.doesNotMatch(noTarget, new RegExp(`aria-label="${FORK_LABEL}"`));
});

test("user messages fork at their own entry and edit the prompt", async (t) => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  t.after(() => {
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete window.matchMedia;
  });
  const forked = [];
  const view = render(React.createElement(MessageView, {
    message: { role: "user", content: "Keep this forkable." },
    entryId: "user-7",
    forkEntryId: "user-7",
    onFork: (entryId, editPrompt) => forked.push([entryId, editPrompt]),
  }));
  await act(async () => { fireEvent.click(view.getByRole("button", { name: FORK_LABEL })); });
  assert.deepEqual(forked, []);
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Fork" })); });
  assert.deepEqual(forked, [["user-7", true]]);
  view.unmount();
});

test("SafeMarkdownBody is wrapped in React.memo", () => {
  assert.equal(SafeMarkdownBody.$$typeof, React.memo(() => null).$$typeof);
});

test("areMessageViewPropsEqual skips re-render when unrelated toolResults change", () => {
  const msg1 = {
    role: "assistant",
    content: [
      { type: "text", text: "Running tool..." },
      { type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "a.ts" } },
    ],
  };
  const res1 = { role: "toolResult", toolCallId: "call-1", content: "file content" };
  const res2 = { role: "toolResult", toolCallId: "call-2", content: "another content" };

  const mapA = new Map([["call-1", res1]]);
  const mapB = new Map([["call-1", res1], ["call-2", res2]]);
  const mapC = new Map([["call-1", { ...res1, content: "modified" }]]);

  const baseProps = { message: msg1, toolResults: mapA };
  // New tool in mapB is unrelated to msg1: props should be considered equal
  assert.equal(areMessageViewPropsEqual(baseProps, { ...baseProps, toolResults: mapB }), true);
  // Change in msg1's own tool: props should NOT be equal
  assert.equal(areMessageViewPropsEqual(baseProps, { ...baseProps, toolResults: mapC }), false);
});

test("haveSameRelevantToolResults and MessageView re-render look up hybrid toolCall blocks by toolCallId over id", () => {
  const hybridMsg = {
    role: "assistant",
    content: [
      { type: "toolCall", id: "fc_item_1", toolCallId: "call_A", toolName: "bash", input: {} },
    ],
  };
  const resA1 = { role: "toolResult", toolCallId: "call_A", content: [{ type: "text", text: "initial output" }] };
  const resA2 = { role: "toolResult", toolCallId: "call_A", content: [{ type: "text", text: "updated output" }] };
  const resLegacyId = { role: "toolResult", toolCallId: "fc_item_1", content: [{ type: "text", text: "wrong lookup" }] };

  const mapA1 = new Map([["call_A", resA1], ["fc_item_1", resLegacyId]]);
  const mapA1Same = new Map([["call_A", resA1], ["fc_item_1", { ...resLegacyId, content: [{ type: "text", text: "changed legacy" }] }]]);
  const mapA2 = new Map([["call_A", resA2], ["fc_item_1", resLegacyId]]);

  // Looking up by toolCallId ("call_A") means changing legacy "fc_item_1" does NOT trigger difference
  assert.equal(haveSameRelevantToolResults(hybridMsg, mapA1, mapA1Same), true);
  // Changing "call_A" returns false
  assert.equal(haveSameRelevantToolResults(hybridMsg, mapA1, mapA2), false);

  // Verify MessageView re-renders with updated tool result when toolResults changes for "call_A"
  const initialProps = {
    isStreaming: true,
    toolCallsDefaultCollapsed: false,
    message: hybridMsg,
    toolResults: mapA1,
  };
  const { container, rerender } = render(React.createElement(MessageView, initialProps));
  assert.match(container.textContent, /initial output/);
  assert.doesNotMatch(container.textContent, /wrong lookup/);

  rerender(React.createElement(MessageView, { ...initialProps, toolResults: mapA2 }));
  assert.match(container.textContent, /updated output/);
  assert.doesNotMatch(container.textContent, /initial output/);
});

test("haveSameRelevantToolResults and areMessageViewPropsEqual handle toolCall with empty string toolCallId", () => {
  const emptyIdMsg = {
    role: "assistant",
    content: [
      { type: "toolCall", toolCallId: "", toolName: "bash", input: {} },
    ],
  };
  const resEmpty1 = { role: "toolResult", toolCallId: "", content: [{ type: "text", text: "empty id output 1" }] };
  const resEmpty2 = { role: "toolResult", toolCallId: "", content: [{ type: "text", text: "empty id output 2" }] };
  const resUnrelated = { role: "toolResult", toolCallId: "other", content: [{ type: "text", text: "other" }] };

  const mapEmpty1 = new Map([["", resEmpty1]]);
  const mapEmpty2 = new Map([["", resEmpty2]]);
  const mapEmpty1WithUnrelated = new Map([["", resEmpty1], ["other", resUnrelated]]);
  const mapEmptyWithoutResult = new Map();

  // Adding a result under "" causes unequal comparison
  assert.equal(haveSameRelevantToolResults(emptyIdMsg, mapEmptyWithoutResult, mapEmpty1), false);
  // Updating result under "" causes unequal comparison
  assert.equal(haveSameRelevantToolResults(emptyIdMsg, mapEmpty1, mapEmpty2), false);
  // Unrelated key changing while "" is unchanged causes equal comparison
  assert.equal(haveSameRelevantToolResults(emptyIdMsg, mapEmpty1, mapEmpty1WithUnrelated), true);

  const baseProps = {
    isStreaming: false,
    message: emptyIdMsg,
    toolResults: mapEmpty1,
  };
  assert.equal(areMessageViewPropsEqual(baseProps, { ...baseProps, toolResults: mapEmpty2 }), false);
  assert.equal(areMessageViewPropsEqual(baseProps, { ...baseProps, toolResults: mapEmpty1WithUnrelated }), true);
});


test("user-message Edit only runs after confirmation, and not once blocked", async (t) => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  t.after(() => {
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete window.matchMedia;
  });
  const edited = [];
  const props = {
    message: { role: "user", content: "Rewind to here." },
    entryId: "user-9",
    onEdit: async (entryId, content) => { edited.push([entryId, content]); return true; },
  };
  const view = render(React.createElement(MessageView, props));
  const editButton = view.getByRole("button", { name: "Jump back here and edit this message" });
  await act(async () => { fireEvent.click(editButton); });
  assert.deepEqual(edited, [], "the Edit button only asks for confirmation");
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Cancel" })); });
  assert.deepEqual(edited, []);
  await act(async () => { fireEvent.click(editButton); });
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Edit" })); });
  assert.deepEqual(edited, [["user-9", "Rewind to here."]]);

  await act(async () => { fireEvent.click(editButton); });
  view.rerender(React.createElement(MessageView, { ...props, editDisabled: true }));
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Edit" })); });
  assert.deepEqual(edited, [["user-9", "Rewind to here."]], "a row blocked while the dialog was open does not edit");
  assert.equal(view.queryByRole("button", { name: "Edit" }), null, "confirming closes the dialog");
  view.unmount();
});

test("an open confirmation closes when the row starts showing another message", async (t) => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  t.after(() => {
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete window.matchMedia;
  });
  const calls = [];
  const row = (entryId, content) => React.createElement(MessageView, {
    message: { role: "user", content },
    entryId,
    onEdit: async (id, text) => { calls.push(["edit", id, text]); return true; },
    onFork: (id) => calls.push(["fork", id]),
  });
  // ChatWindow keys rows by index, so a history swap reuses this component for another entry.
  const view = render(row("user-1", "Selected."));
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Jump back here and edit this message" })); });
  view.rerender(row("user-2", "Someone else."));
  assert.equal(view.queryByRole("button", { name: "Edit" }), null, "the Edit dialog closes");

  await act(async () => { fireEvent.click(view.getByRole("button", { name: FORK_LABEL })); });
  view.rerender(row("user-3", "Another one."));
  assert.equal(view.queryByRole("button", { name: "Fork" }), null, "the Fork dialog closes");

  view.rerender(row("user-1", "Selected."));
  assert.equal(view.queryByRole("button", { name: "Edit" }), null, "returning to the entry does not reopen its Edit dialog");
  view.rerender(row("user-2", "Someone else."));
  view.rerender(row("user-3", "Another one."));
  assert.equal(view.queryByRole("button", { name: "Fork" }), null, "returning to the entry does not reopen its Fork dialog");

  // Edit can drop out (onEdit withdrawn) while its dialog is open; it must not come back by itself.
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Jump back here and edit this message" })); });
  view.rerender(React.createElement(MessageView, { message: { role: "user", content: "Another one." }, entryId: "user-3" }));
  view.rerender(row("user-3", "Another one."));
  assert.equal(view.queryByRole("button", { name: "Edit" }), null, "Edit returning does not reopen its dialog");
  assert.deepEqual(calls, []);
  view.unmount();
});

test("a `!` run renders as a shell card with its command, status and output", () => {
  const shell = (message) => {
    const view = render(React.createElement(MessageView, { message: { role: "bashExecution", ...message } }));
    return { view, header: view.container.querySelector(".shell-run-header") };
  };

  const ok = shell({ command: "git status", output: "clean\n", exitCode: 0 });
  assert.equal(ok.header.querySelector(".shell-run-command").textContent, "git status");
  assert.equal(ok.view.container.querySelector(".shell-run-output"), null, "collapsed until opened");
  fireEvent.click(ok.header);
  assert.equal(ok.view.container.querySelector(".shell-run-output").textContent, "clean\n");
  assert.equal(ok.view.container.querySelector(".shell-run-failed"), null);
  assert.equal(ok.header.querySelector(".shell-run-tag"), null, "only excluded runs are tagged");
  fireEvent.click(ok.header);
  assert.equal(ok.view.container.querySelector(".shell-run-output"), null, "the header closes it again");
  cleanup();

  const failed = shell({ command: "false", output: "", exitCode: 1 });
  assert.match(failed.header.querySelector(".shell-run-status").textContent, /exit 1/);
  assert.ok(failed.view.container.querySelector(".shell-run-failed"));
  fireEvent.click(failed.header);
  assert.equal(failed.view.container.querySelector(".shell-run-output").textContent, "(no output)");
  cleanup();

  const cancelled = shell({ command: "sleep 9", output: "", cancelled: true });
  assert.match(cancelled.header.querySelector(".shell-run-status").textContent, /cancelled/);
  cleanup();

  const pending = shell({ command: "make", output: "" });
  assert.ok(pending.header.querySelector(".activity-row-spinner"), "a running command shows a spinner");
  assert.equal(pending.header.getAttribute("aria-disabled"), "true", "the header cannot be toggled while it runs");
  fireEvent.click(pending.header);
  assert.equal(pending.header.getAttribute("aria-expanded"), "false");
  assert.equal(pending.view.container.querySelector(".shell-run-output"), null, "no empty output while it runs");
});

test("shell card expansion resets for a different run but survives output updates", () => {
  const message = { role: "bashExecution", command: "printf hello", output: "hello", exitCode: 0, timestamp: 10 };
  const view = render(React.createElement(MessageView, { message }));
  const header = () => view.container.querySelector(".shell-run-header");
  fireEvent.click(header());
  assert.equal(header().getAttribute("aria-expanded"), "true");
  view.rerender(React.createElement(MessageView, { message: { ...message, output: "hello\n" } }));
  assert.equal(header().getAttribute("aria-expanded"), "true", "refreshing the same run keeps the reader's expansion");
  view.rerender(React.createElement(MessageView, { message: { ...message, timestamp: 20 } }));
  assert.equal(header().getAttribute("aria-expanded"), "false", "a different run of the same command starts collapsed");
});

test("a branch switch that reuses the card for another untimed run of the same command starts it collapsed", () => {
  const message = { role: "bashExecution", command: "ls", output: "a", exitCode: 0 };
  const view = render(React.createElement(MessageView, { message, entryId: "e1" }));
  const header = () => view.container.querySelector(".shell-run-header");
  fireEvent.click(header());
  view.rerender(React.createElement(MessageView, { message: { ...message }, entryId: "e1" }));
  assert.equal(header().getAttribute("aria-expanded"), "true", "a reload of the same entry keeps it open");
  view.rerender(React.createElement(MessageView, { message: { ...message, output: "b" }, entryId: "e2" }));
  assert.equal(header().getAttribute("aria-expanded"), "false");
});

test("a successful shell card exposes its outcome in its accessible name", () => {
  const view = render(React.createElement(MessageView, {
    message: { role: "bashExecution", command: "true", output: "", exitCode: 0 },
  }));
  assert.ok(view.getByRole("button", { name: /true.*succeeded/i }));
});

test("a long text-only user message folds to five lines inside the bubble, not through the 300px cap", (t) => {
  const { restore } = stubFoldLayout();
  t.after(restore);
  const view = render(React.createElement(MessageView, { message: { role: "user", content: "first line\nsecond line\nthird line\n".repeat(50) } }));
  const bubble = view.container.querySelector(".chat-message-card");
  assert.ok(bubble, "no user bubble rendered");
  // The clamp (`.chat-user-bubble-fold`, five lines in CSS) sits on an inner element; the bubble itself is uncapped
  // so a wheel over the folded text reaches the chat instead of a bubble that scrolls inside.
  const fold = bubble.querySelector(".chat-user-bubble-fold");
  assert.ok(fold?.querySelector("[data-message-text]"), "the text is inside the folding element");
  assert.equal(bubble.style.maxHeight, "none");
  assert.equal(bubble.style.overflowY, "visible");
  assert.ok(view.getByRole("button", { name: "Show full input" }), "more than five lines fold, with the toggle");
});

test("a user message with images keeps the taller collapsed cap", () => {
  const view = render(React.createElement(MessageView, { message: { role: "user", content: [
    { type: "text", text: "see this" },
    { type: "image", source: { type: "base64", data: "iVBORw0KGgo=", media_type: "image/png" } },
  ] } }));
  const bubble = view.container.querySelector(".chat-message-card");
  assert.ok(bubble, "no user bubble rendered");
  assert.equal(bubble.style.maxHeight, "300px");
});

test("user-bubble overflow toggle appears when a late-loading image pushes past the cap", (t) => {
  // Layout stub: the bubble fits its text at first; a loaded image grows
  // its scroll height past the 300px cap without resizing the capped box,
  // so the ResizeObserver never fires and only an image-load re-measure
  // can reveal the overflow.
  const originalResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe() {}
    disconnect() {}
  };
  const proto = window.HTMLElement.prototype;
  const scrollHeight = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
  const clientHeight = Object.getOwnPropertyDescriptor(proto, "clientHeight");
  let grown = false;
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get() { return grown ? 900 : 300; } });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get() { return 300; } });
  t.after(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    for (const [name, descriptor] of [["scrollHeight", scrollHeight], ["clientHeight", clientHeight]]) {
      if (descriptor) Object.defineProperty(proto, name, descriptor);
      else delete proto[name];
    }
  });

  const view = render(React.createElement(MessageView, {
    message: {
      role: "user",
      content: [{ type: "image", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", mimeType: "image/png" }],
    },
  }));
  assert.equal(view.queryByRole("button", { name: "Show full input" }), null);
  const img = view.container.querySelector("img");
  assert.ok(img, "user-bubble image must render");
  grown = true;
  fireEvent.load(img);
  assert.ok(view.getByRole("button", { name: "Show full input" }), "image load must re-measure overflow and reveal the toggle");
});

test("user photos with a media URL render a lazy thumbnail and open the original in the viewer", () => {
  const view = render(React.createElement(MessageView, {
    message: { role: "user", content: [{ type: "image", mimeType: "image/png", url: "/api/media/photo" }] },
  }));
  const button = view.getByRole("button", { name: "Open image preview" });
  const img = button.querySelector("img");
  assert.equal(img.getAttribute("src"), "/api/media/photo?thumb=1");
  assert.equal(img.getAttribute("loading"), "lazy");
  assert.equal(img.getAttribute("decoding"), "async");
  assert.equal(button.getAttribute("data-lightbox-src"), "/api/media/photo");
  // Holding today's tallest photo height keeps the chat from jumping while the thumbnail loads.
  assert.equal(button.parentElement.style.height, "240px");
  assert.equal(button.parentElement.style.minWidth, "96px");
  fireEvent.load(img);
  assert.equal(button.parentElement.style.height, "", "the slot releases its height once the photo loads");
  assert.equal(button.parentElement.style.minWidth, "");
});

test("inline user photos from a pending message or older daemon still render", () => {
  const view = render(React.createElement(MessageView, {
    message: {
      role: "user",
      content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }],
    },
  }));
  const img = view.container.querySelector("img");
  assert.equal(img.getAttribute("src"), "data:image/png;base64,QUJD");
  assert.equal(img.closest("button").getAttribute("data-lightbox-src"), "data:image/png;base64,QUJD");
});

test("origin user photos with a media URL use the thumbnail and open the original", () => {
  const view = render(React.createElement(MessageView, {
    message: {
      role: "user",
      content: [{ type: "text", text: `${sessionHeader}\n\nSee the screenshot.` }, { type: "image", mimeType: "image/png", url: "/api/media/origin" }],
      origin: sessionOrigin,
    },
  }));
  const img = view.container.querySelector("img");
  assert.equal(img.getAttribute("src"), "/api/media/origin?thumb=1");
  assert.equal(img.getAttribute("loading"), "lazy");
  assert.equal(img.closest("button").getAttribute("data-lightbox-src"), "/api/media/origin");
  assert.equal(img.closest("button").parentElement.style.height, "240px");
  fireEvent.load(img);
  assert.equal(img.closest("button").parentElement.style.height, "");
});
