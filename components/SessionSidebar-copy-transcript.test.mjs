import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
const { cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react/pure.js");
const { SessionItem } = await import("./SessionSidebar-rows.tsx");

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

const SESSION = {
  path: "/tmp/session-copy.jsonl",
  id: "session-copy",
  cwd: "/tmp/project",
  name: "Copy me",
  created: "2026-01-01T00:00:00.000Z",
  modified: "2026-01-01T00:00:00.000Z",
  messageCount: 3,
  firstMessage: "hello",
};

test("Copy transcript fetches with deferMedia=1 and still copies full tool inputs and results", async () => {
  const longInput = "ARG".repeat(1_000);
  const longResult = "RESULT".repeat(1_000);
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return Response.json({
      info: { cwd: "/tmp/project" },
      context: {
        messages: [
          { role: "user", content: "hello" },
          {
            role: "assistant", provider: "t", model: "m",
            content: [{ type: "toolCall", toolCallId: "call-copy", toolName: "bash", input: { command: "run", payload: longInput } }],
          },
          { role: "toolResult", toolCallId: "call-copy", toolName: "bash", content: [{ type: "text", text: longResult }] },
        ],
      },
    });
  };
  let copied = null;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text) => { copied = text; } },
  });

  const view = render(React.createElement(SessionItem, {
    session: SESSION,
    isSelected: false,
    relativeTimeNow: Date.parse("2026-01-01T00:01:00.000Z"),
    onClick: () => {},
  }));
  fireEvent.click(view.getByRole("button", { name: "Project actions" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /Copy transcript/ }));
  await waitFor(() => assert.ok(copied !== null, "the transcript reaches the clipboard"));
  assert.equal(requests.length, 1);
  assert.match(requests[0], /\/api\/sessions\/session-copy\?deferMedia=1$/);
  assert.equal(requests[0].includes("deferBodies"), false, "Copy transcript keeps every tool body");
  assert.ok(copied.includes(longInput), "full tool-call arguments are copied");
  assert.ok(copied.includes(longResult), "full tool results are copied");
});
