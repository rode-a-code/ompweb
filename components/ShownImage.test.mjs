import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react/pure.js");

// jsdom has no native modal dialog or ResizeObserver: enough for the lightbox to mount.
if (window.HTMLDialogElement) {
  if (!window.HTMLDialogElement.prototype.showModal) {
    window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute("open", ""); };
  }
  if (!window.HTMLDialogElement.prototype.close) {
    window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute("open"); };
  }
}
globalThis.ResizeObserver ??= class ResizeObserver { observe() {} unobserve() {} disconnect() {} };

const { ShownImage } = await import("./ShownImage.tsx");
const { MessageView } = await import("./MessageView.tsx");

afterEach(cleanup);

const block = (input = { path: "chart.png" }) => ({ type: "toolCall", toolCallId: "call-1", toolName: "show_image", input });

const shownResult = (images, { caption } = {}) => ({
  role: "toolResult",
  toolCallId: "call-1",
  toolName: "show_image",
  content: [
    { type: "text", text: images.map(([name, width, height]) => `Shown to the user: ${name} (${width}x${height})`).join("\n") },
    ...images.map(([, , , url]) => ({ type: "image", url })),
  ],
  ...(caption ? { details: { caption } } : {}),
});

test("a running show_image call shows a fixed-size placeholder", () => {
  render(React.createElement(ShownImage, { block: block() }));
  const placeholder = screen.getByRole("status");
  assert.match(placeholder.className, /shown-image-placeholder/);
  assert.match(placeholder.textContent, /Showing image/);
  assert.equal(screen.queryByRole("img"), null);
});

test("a failed show_image call shows one line with the reason", () => {
  render(React.createElement(ShownImage, {
    block: block(),
    result: {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "show_image",
      isError: true,
      content: [{ type: "text", text: "Image file not found: chart.png" }],
    },
  }));
  const alert = screen.getByRole("alert");
  assert.match(alert.className, /shown-image-error/);
  assert.match(alert.textContent, /Image file not found: chart\.png/);
  assert.equal(screen.queryByRole("img"), null);
});

test("MessageView renders a show_image call through the card hook, with reserved dimensions and caption", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Here it is:" },
        { type: "toolCall", toolCallId: "call-1", toolName: "show_image", input: { path: "chart.png", caption: "Quarterly revenue" } },
      ],
    },
    toolResults: new Map([["call-1", shownResult([["chart.png", 640, 480, "/api/media/abc"]])]]),
  }));
  assert.match(html, /class="shown-image-card"/);
  assert.match(html, /src="\/api\/media\/abc"/);
  assert.match(html, /alt="chart\.png"/);
  assert.match(html, /aspect-ratio:640 \/ 480/);
  assert.match(html, /Quarterly revenue/);
  // Old history without `captions` renders as it did: one caption after the image, none under it.
  assert.equal(html.split("shown-image-caption").length - 1, 1);
  assert.doesNotMatch(html, /data-lightbox-caption=/);
  // No generic tool-card chrome around it.
  assert.doesNotMatch(html, /tool-call-card|tool-call-row/);
});

test("each image shows its own caption under it, the shared one after the last, and both travel to the viewer", () => {
  const result = {
    ...shownResult([
      ["one.png", 100, 50, "/api/media/one"],
      ["two.png", 200, 100, "/api/media/two"],
    ]),
    // Live details carry the captions until history strips them; the input wins where it has them.
    details: { captions: ["From details", "Second"], caption: "Both" },
  };
  render(React.createElement(ShownImage, { block: block({ paths: ["one.png", "two.png"], captions: ["First", ""] }), result }));
  const card = document.querySelector(".shown-image-card");
  const figures = card.querySelectorAll(".shown-image-figure");
  assert.equal(figures.length, 2);
  assert.equal(figures[0].querySelector(".shown-image-caption").textContent, "First", "the input's caption for the first image");
  assert.equal(figures[1].querySelector(".shown-image-caption").textContent, "Second", "an empty input entry falls back to the details");
  assert.deepEqual(
    [...card.children].filter((node) => node.classList.contains("shown-image-caption")).map((node) => node.textContent),
    ["Both"],
    "the shared caption closes the card once",
  );
  const triggers = card.querySelectorAll("[data-lightbox-item]");
  assert.equal(triggers[0].getAttribute("data-lightbox-caption"), "First");
  assert.equal(triggers[0].getAttribute("data-lightbox-group-caption"), "Both");

  fireEvent.click(screen.getByRole("button", { name: "Open image preview: two.png" }));
  const dialog = screen.getByRole("dialog", { name: "Image preview" });
  // The toolbar names the picture; the captions stand under it.
  assert.equal(dialog.querySelector(".image-lightbox-title").textContent, "two.png");
  assert.equal(dialog.querySelector(".image-lightbox-caption-own").textContent, "Second");
  assert.equal(dialog.querySelector(".image-lightbox-caption-group").textContent, "Both");
  fireEvent.keyDown(dialog, { key: "ArrowLeft" });
  assert.equal(dialog.querySelector(".image-lightbox-caption-own").textContent, "First");
  assert.equal(dialog.querySelector("img.image-lightbox-img").getAttribute("src"), "/api/media/one");
});

test("a single image given only `captions` shows that caption under it and no shared one", () => {
  render(React.createElement(ShownImage, { block: block({ path: "chart.png", captions: ["Only one"] }), result: shownResult([["chart.png", 640, 480, "/api/media/abc"]]) }));
  const captions = document.querySelectorAll(".shown-image-caption");
  assert.deepEqual([...captions].map((node) => node.textContent), ["Only one"]);
  assert.ok(captions[0].closest(".shown-image-figure"), "under its image");
});

test("tapping a shown image opens the lightbox and steps through the call's images", () => {
  const result = shownResult([
    ["one.png", 100, 50, "/api/media/one"],
    ["two.png", 200, 100, "/api/media/two"],
  ], { caption: "Both charts" });
  render(React.createElement(ShownImage, { block: block({ path: "one.png" }), result }));
  assert.match(screen.getByText("Both charts").className, /shown-image-caption/);

  fireEvent.click(screen.getByRole("button", { name: "Open image preview: one.png" }));
  const dialog = screen.getByRole("dialog", { name: "Image preview" });
  assert.match(dialog.querySelector(".image-lightbox-title").textContent, /one\.png/);
  assert.equal(dialog.querySelector(".image-lightbox-counter").textContent, "1 / 2");

  fireEvent.click(screen.getByRole("button", { name: "Next image" }));
  assert.match(dialog.querySelector(".image-lightbox-title").textContent, /two\.png/);
  assert.equal(dialog.querySelector(".image-lightbox-counter").textContent, "2 / 2");
  assert.equal(dialog.querySelector("img.image-lightbox-img").getAttribute("src"), "/api/media/two");

  fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
  assert.equal(dialog.querySelector("img.image-lightbox-img").getAttribute("src"), "/api/media/one");

  fireEvent.keyDown(dialog, { key: "Escape" });
  assert.equal(screen.queryByRole("dialog", { name: "Image preview" }), null, "Escape closes the lightbox");
});
