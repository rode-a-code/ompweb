import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import React from "react";
const { act, cleanup, fireEvent, render } = await import("@testing-library/react/pure.js");

const { ChatInput } = await import("./ChatInput.tsx");
const { clearDraft, getDraft, setDraft } = await import("@/lib/draft-store");

const KEY = "attachment-layer";

beforeEach(() => {
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
});
afterEach(() => {
  cleanup();
  clearDraft(KEY);
  delete window.matchMedia;
});

/** A composer whose draft holds one text file. */
function composer(props) {
  setDraft(KEY, { value: "", images: [], files: [{ name: "notes.txt", mimeType: "text/plain", content: "hi", size: 2 }] });
  return render(React.createElement(ChatInput, { async onSend() { return { status: "accepted" }; }, isStreaming: false, draftKey: KEY, ...props }));
}

test("without a layer the chips sit in the composer, as before", () => {
  const view = composer();
  assert.match(view.container.textContent, /notes\.txt/);
});

test("with a layer the chips render into it, each taking its own pointer", async () => {
  const layer = document.body.appendChild(document.createElement("div"));
  layer.style.pointerEvents = "none";
  try {
    const view = composer({ attachmentLayer: layer });
    assert.doesNotMatch(view.container.textContent, /notes\.txt/, "no band of chips in the composer column");
    const chip = layer.firstElementChild.firstElementChild;
    assert.match(chip.textContent, /notes\.txt/);
    // The layer lets the transcript through; the chip is a box of its own that catches the pointer again.
    assert.equal(chip.style.display, "contents", "the chip itself stays the flex item of its row");
    assert.equal(chip.style.pointerEvents, "auto");
    // Its controls work from there.
    await act(async () => { fireEvent.click(chip.querySelector(".attachment-remove-button")); });
    assert.equal(getDraft(KEY)?.files.length ?? 0, 0, "the file was removed from the draft");
    assert.equal(layer.textContent, "", "and its chip with it");
  } finally {
    layer.remove();
  }
});
