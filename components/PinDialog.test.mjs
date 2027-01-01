import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { after, afterEach } from "node:test";
import React from "react";
const { act, cleanup, render, screen } = await import("@testing-library/react/pure.js");
const { default: userEvent } = await import("@testing-library/user-event");

const { PinDialogHost, openPinDialog, withUnlocked } = await import("./PinDialog.tsx");
const { applyLockFrame, resetLockStoreForTests } = await import("../lib/lock-store.ts");

const status = (unlocked) => ({
  configured: true, unlocked, autoLockMinutes: 30, remainingMs: unlocked ? 30 * 60_000 : null,
  ids: [], sessions: [], workspaces: [], working: 0, waiting: 0,
});
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });
afterEach(() => {
  cleanup();
  resetLockStoreForTests();
  localStorage.clear();
});

test("Change PIN on a locked browser asks for the PIN and then gives a form that can be sent", async () => {
  const posted = [];
  globalThis.fetch = async (url, init) => {
    if (init?.method === "POST") posted.push(JSON.parse(init.body));
    return Response.json(status(true));
  };
  applyLockFrame(status(false));
  render(React.createElement(PinDialogHost));
  const user = userEvent.setup();

  act(() => { withUnlocked(() => openPinDialog("change")); });
  await user.type(screen.getByLabelText("PIN"), "1234");
  assert.equal(document.querySelector("input[type=password]"), null, "browsers offer to save what a password field sends");
  await user.click(screen.getByRole("button", { name: "Unlock" }));

  await user.type(await screen.findByLabelText("Current PIN"), "1234");
  await user.type(screen.getByLabelText("New PIN"), "5678");
  await user.type(screen.getByLabelText("Repeat the PIN"), "5678");
  await user.click(screen.getByRole("button", { name: "Change PIN" }));

  assert.deepEqual(posted.at(-1), { op: "change-pin", pin: "1234", next: "5678" });
});
