import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { after, afterEach } from "node:test";
import React from "react";
const { act, cleanup, render, screen, waitFor } = await import("@testing-library/react/pure.js");

const { ChatInput } = await import("./ChatInput.tsx");
const { stubDesktop, stubPhone } = await import("../tests/mobile-viewport.mjs");

// A phone's Send is an icon, so while files upload the count stays drawn beside
// the spinner (the full "N uploading" is the accessible name). Uploads take the
// HTTP routes here: no shared worker in jsdom. The open is answered, the bytes
// never are, so the file stays uploading.
const previousFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  if (url === "/api/uploads" && (init.method ?? "GET") === "POST") return json({ received: 0 });
  if (String(url).startsWith("/api/uploads/") && init.method === "PUT") return new Promise(() => {});
  return json({});
};
URL.createObjectURL = () => "blob:omp-test/preview";
URL.revokeObjectURL = () => {};

const cleanups = [];
after(() => { globalThis.fetch = previousFetch; });
afterEach(() => {
  cleanup();
  while (cleanups.length > 0) cleanups.pop()();
  localStorage.clear();
});

async function uploadingComposer() {
  const ref = React.createRef();
  render(React.createElement(ChatInput, {
    ref,
    draftKey: "mobile-uploads",
    async onSend() { return { status: "accepted" }; },
    onAbort() {},
    isStreaming: false,
  }));
  const zip = new File([new Uint8Array([0x50, 0x4b, 3, 4, 0, 0, 0, 0])], "data.zip", { type: "application/zip" });
  await act(async () => { ref.current.addFiles([zip]); });
  return waitFor(() => {
    const send = screen.getByRole("button", { name: /1 uploading/ });
    assert.ok(send.classList.contains("composer-primary-action"));
    return send;
  });
}

test("a phone keeps the upload count visible next to the icon-only Send", async () => {
  const phone = stubPhone();
  cleanups.push(() => phone.restore());
  const send = await uploadingComposer();
  assert.equal(send.querySelector(".sr-only")?.textContent, "1 uploading", "the full label is the accessible name");
  const count = send.querySelector('span[aria-hidden="true"]');
  assert.equal(count?.textContent, "1", "the count is what shows");
  assert.equal(count.classList.contains("sr-only"), false);
  assert.ok(send.querySelector("svg"), "the spinner marks it busy");
  assert.equal(send.disabled, true, "Send waits for the upload");
});

test("a desktop still spells the upload out", async () => {
  const desktop = stubDesktop();
  cleanups.push(() => desktop.restore());
  const send = await uploadingComposer();
  assert.equal(send.querySelector(".sr-only"), null);
  assert.match(send.textContent, /1 uploading/);
});
