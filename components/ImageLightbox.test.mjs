import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react/pure.js");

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

const { MessageView } = await import("./MessageView.tsx");
const { MarkdownBody } = await import("./MarkdownBody.tsx");
const { ClickableImage, ImageLightbox, collectLightboxItems, fitZoom, stepZoom } = await import("./ImageLightbox.tsx");

afterEach(cleanup);

test("user image blocks render as click-to-preview thumbnails", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image", data: "QUJD", mimeType: "image/png" },
      ],
    },
  }));

  assert.match(html, /<button[^>]*class="image-clickable"/);
  assert.match(html, /src="data:image\/png;base64,QUJD"/);
});

test("markdown images render as click-to-preview thumbnails", () => {
  const html = renderToStaticMarkup(React.createElement(MarkdownBody, null, "![diagram](https://example.com/a.png)"));

  assert.match(html, /<button[^>]*class="image-clickable"/);
  assert.match(html, /src="https:\/\/example.com\/a.png"/);
  assert.match(html, /alt="diagram"/);
});

test("custom message images render as click-to-preview thumbnails", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "advisor",
      content: [{ type: "image", data: "QUJD", mimeType: "image/png" }],
    },
  }));

  assert.match(html, /<button[^>]*class="image-clickable"/);
  assert.match(html, /src="data:image\/png;base64,QUJD"/);
});

test("click-to-preview keeps image attributes and starts closed", () => {
  const html = renderToStaticMarkup(React.createElement(ClickableImage, {
    src: "data:image/gif;base64,R0lGOD",
    alt: "x",
    className: "markdown-inline-img",
    // Override the hard-coded loading="lazy" to prove rest props reach the img.
    loading: "eager",
  }));

  assert.match(html, /<button[^>]*class="image-clickable"/);
  assert.match(html, /src="data:image\/gif;base64,R0lGOD"/);
  assert.match(html, /alt="x"/);
  assert.match(html, /class="markdown-inline-img"/);
  assert.match(html, /loading="eager"/);
  // The trigger's accessible name carries the meaningful alt text.
  assert.match(html, /aria-label="Open image preview: x"/);
  assert.doesNotMatch(html, /image-lightbox-dialog/);
});

test("pure image links render the preview directly without an anchor wrapper", () => {
  const html = renderToStaticMarkup(React.createElement(MarkdownBody, null, "[![diagram](https://example.com/a.png)](https://example.com/page)"));

  // The preview supersedes the link: no anchor, no invalid <a><button> nesting.
  assert.doesNotMatch(html, /<a[^>]*>/);
  assert.match(html, /<button[^>]*class="image-clickable"/);
  assert.match(html, /src="https:\/\/example.com\/a.png"/);
});

test("mixed links keep the caption linked and render the image preview beside it", () => {
  const html = renderToStaticMarkup(React.createElement(MarkdownBody, null, "[open ![diagram](https://example.com/a.png)](https://example.com/page)"));

  // Caption stays a link; the image preview is NOT nested inside the anchor.
  assert.match(html, /<a[^>]*>open[^<]*<\/a><button[^>]*class="image-clickable"/);
  assert.doesNotMatch(html, /<button[^>]*class="image-clickable"[\s\S]*?<\/a>/);
  assert.match(html, /src="https:\/\/example.com\/a.png"/);
});

test("formatted image links unwrap the anchor and keep the formatting", () => {
  const html = renderToStaticMarkup(React.createElement(MarkdownBody, null, "[**![diagram](https://example.com/a.png)**](https://example.com/page)"));

  // Image-only link wrapped in formatting: no anchor; the button may live
  // inside <strong> (valid) but never inside <a>.
  assert.doesNotMatch(html, /<a[^>]*>/);
  assert.match(html, /<strong><button[^>]*class="image-clickable"/);
  assert.match(html, /src="https:\/\/example.com\/a.png"/);
});

test("formatted mixed links keep text formatted and linked, preview beside", () => {
  const html = renderToStaticMarkup(React.createElement(MarkdownBody, null, "[**open ![diagram](https://example.com/a.png)**](https://example.com/page)"));

  assert.match(html, /<a[^>]*><strong>open[^<]*<\/strong><\/a><button[^>]*class="image-clickable"/);
  assert.doesNotMatch(html, /<button[^>]*class="image-clickable"[\s\S]*?<\/a>/);
});

test("whitespace-only text around an image link still unwraps the anchor", () => {
  const html = renderToStaticMarkup(React.createElement(MarkdownBody, null, "[ ![diagram](https://example.com/a.png) ](https://example.com/page)"));

  // Surrounding spaces are not link content — the preview supersedes the link.
  assert.doesNotMatch(html, /<a[^>]*>/);
  assert.match(html, /<button[^>]*class="image-clickable"/);
});

test("missing image sources render nothing", () => {
  assert.equal(renderToStaticMarkup(React.createElement(ClickableImage, { src: "" })), "");
});

test("fitZoom fits big images to the viewport and keeps small ones at real size", () => {
  // 6000×4000 in a 366×700 phone viewport: limited by width.
  assert.equal(fitZoom({ width: 6000, height: 4000 }, { width: 366, height: 700 }), 0.061);
  // Limited by height on a wide desktop.
  assert.equal(fitZoom({ width: 1000, height: 2000 }, { width: 1800, height: 1000 }), 0.5);
  assert.equal(fitZoom({ width: 200, height: 100 }, { width: 1800, height: 1000 }), 1);
  // Not yet laid out or no intrinsic size: real size rather than 0 or Infinity.
  assert.equal(fitZoom({ width: 6000, height: 4000 }, { width: 0, height: 0 }), 1);
  assert.equal(fitZoom({ width: 0, height: 0 }, { width: 366, height: 700 }), 1);
});

test("stepZoom moves by ×1.25 down to min(fit, 10%) and up to 800%", () => {
  assert.equal(stepZoom(1, 1, 1), 1.25);
  assert.equal(stepZoom(1, -1, 1), 0.8);
  assert.equal(stepZoom(0.061 * 1.25, -1, 0.061), 0.061);
  assert.equal(stepZoom(0.061, -1, 0.061), 0.061, "cannot zoom out past the fitted size of a huge image");
  assert.equal(stepZoom(0.11, -1, 0.5), 0.1);
  assert.equal(stepZoom(7, 1, 0.5), 8);
});

const shownBlock = { type: "toolCall", toolCallId: "call-1", toolName: "show_image", input: { path: "chart.png" } };
const shownResult = {
  role: "toolResult",
  toolCallId: "call-1",
  toolName: "show_image",
  content: [
    { type: "text", text: "Shown to the user: chart.png (100x50)" },
    { type: "image", url: "/api/media/chart" },
  ],
};

function renderTranscript() {
  return render(React.createElement("div", { role: "log", "aria-label": "Conversation" },
    React.createElement(MessageView, {
      message: {
        role: "user",
        content: [
          { type: "text", text: "two pictures" },
          { type: "image", data: "QUJD", mimeType: "image/png" },
          { type: "image", data: "REVG", mimeType: "image/png" },
        ],
      },
    }),
    React.createElement(MessageView, {
      message: { role: "assistant", content: [shownBlock] },
      toolResults: new Map([[shownBlock.toolCallId, shownResult]]),
    }),
    React.createElement(MarkdownBody, null, "![diagram](https://example.com/diagram.png)"),
  ));
}

test("collectLightboxItems carries each trigger's captions with it; an empty attribute is none", () => {
  const log = document.createElement("div");
  log.setAttribute("role", "log");
  log.innerHTML = [
    '<button data-lightbox-item="" data-lightbox-src="/a" data-lightbox-alt="a.png"></button>',
    '<button data-lightbox-item="" data-lightbox-src="/b" data-lightbox-alt="b.png" data-lightbox-caption="Own" data-lightbox-group-caption="Shared"></button>',
    '<button data-lightbox-item="" data-lightbox-src="/c" data-lightbox-alt="c.png" data-lightbox-caption="" data-lightbox-group-caption="Shared only"></button>',
  ].join("");
  document.body.appendChild(log);
  try {
    const collected = collectLightboxItems(log.querySelectorAll("[data-lightbox-item]")[1], { images: [], index: 0 });
    assert.equal(collected.index, 1);
    assert.deepEqual(collected.images, [
      { src: "/a", alt: "a.png" },
      { src: "/b", alt: "b.png", caption: "Own", groupCaption: "Shared" },
      { src: "/c", alt: "c.png", groupCaption: "Shared only" },
    ]);
  } finally {
    log.remove();
  }
});

test("a caption stands under the picture, never in the toolbar, and a tap on it closes nothing", () => {
  let closed = 0;
  render(React.createElement(ImageLightbox, {
    images: [
      { src: "/api/media/one", alt: "one.png", caption: "Own caption", groupCaption: "Shared caption" },
      { src: "/api/media/two", alt: "two.png" },
    ],
    onClose: () => { closed += 1; },
  }));
  const dialog = screen.getByRole("dialog", { name: "Image preview" });
  // The toolbar names the picture only, with the full name as its tooltip.
  const title = dialog.querySelector(".image-lightbox-title");
  assert.equal(title.textContent, "one.png");
  assert.equal(title.getAttribute("title"), "one.png");
  const caption = dialog.querySelector(".image-lightbox-caption");
  assert.equal(caption.querySelector(".image-lightbox-caption-own").textContent, "Own caption");
  assert.equal(caption.querySelector(".image-lightbox-caption-group").textContent, "Shared caption");
  fireEvent.click(caption.querySelector(".image-lightbox-caption-own"));
  assert.equal(closed, 0);

  // Arrow keys keep stepping; a picture without captions shows no bar.
  fireEvent.keyDown(dialog, { key: "ArrowRight" });
  assert.equal(dialog.querySelector("img.image-lightbox-img").getAttribute("src"), "/api/media/two");
  assert.equal(dialog.querySelector(".image-lightbox-caption"), null);
  fireEvent.keyDown(dialog, { key: "ArrowLeft" });
  assert.ok(dialog.querySelector(".image-lightbox-caption"));
  assert.equal(closed, 0);
});

test("the lightbox steps through every loaded transcript picture in reading order", () => {
  renderTranscript();
  const triggers = Array.from(document.querySelectorAll("[data-lightbox-item]"));
  assert.equal(triggers.length, 4);

  fireEvent.click(triggers[0]);
  const dialog = screen.getByRole("dialog", { name: "Image preview" });
  const counter = () => dialog.querySelector(".image-lightbox-counter").textContent;
  const viewedSrc = () => dialog.querySelector("img.image-lightbox-img").getAttribute("src");
  assert.equal(counter(), "1 / 4");
  assert.equal(viewedSrc(), "data:image/png;base64,QUJD");
  assert.equal(screen.getByRole("button", { name: "Previous image" }).getAttribute("aria-disabled"), "true");

  fireEvent.keyDown(dialog, { key: "ArrowRight" });
  assert.equal(viewedSrc(), "data:image/png;base64,REVG");
  assert.equal(counter(), "2 / 4");

  fireEvent.keyDown(dialog, { key: "ArrowRight" });
  assert.equal(viewedSrc(), "/api/media/chart");
  assert.equal(counter(), "3 / 4");

  fireEvent.keyDown(dialog, { key: "ArrowRight" });
  assert.equal(viewedSrc(), "https://example.com/diagram.png");
  assert.equal(counter(), "4 / 4");
  const next = screen.getByRole("button", { name: "Next image" });
  assert.equal(next.getAttribute("aria-disabled"), "true", "no wrap at the last picture");
  fireEvent.keyDown(dialog, { key: "ArrowRight" });
  assert.equal(counter(), "4 / 4");
  fireEvent.click(next);
  assert.equal(counter(), "4 / 4");

  fireEvent.keyDown(dialog, { key: "ArrowLeft" });
  assert.equal(viewedSrc(), "/api/media/chart");
  assert.equal(counter(), "3 / 4");

  fireEvent.keyDown(dialog, { key: "Home" });
  assert.equal(counter(), "1 / 4");
  assert.equal(viewedSrc(), "data:image/png;base64,QUJD");
  assert.equal(screen.getByRole("button", { name: "Previous image" }).getAttribute("aria-disabled"), "true");
  fireEvent.keyDown(dialog, { key: "ArrowLeft" });
  assert.equal(counter(), "1 / 4");

  fireEvent.keyDown(dialog, { key: "End" });
  assert.equal(counter(), "4 / 4");
  assert.equal(viewedSrc(), "https://example.com/diagram.png");
});

test("navigation keys in the open lightbox do not reach document handlers", () => {
  renderTranscript();
  fireEvent.click(document.querySelectorAll("[data-lightbox-item]")[0]);
  const dialog = screen.getByRole("dialog", { name: "Image preview" });

  const seen = [];
  const onKeyDown = (event) => { seen.push(event.key); };
  document.addEventListener("keydown", onKeyDown);
  try {
    for (const key of ["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown", "Home", "End"]) {
      fireEvent.keyDown(dialog, { key });
    }
  } finally {
    document.removeEventListener("keydown", onKeyDown);
  }
  assert.deepEqual(seen, []);
});

test("a single picture opens without arrows or counter", () => {
  render(React.createElement(ClickableImage, { src: "https://example.com/only.png", alt: "only" }));
  fireEvent.click(screen.getByRole("button", { name: "Open image preview: only" }));
  const dialog = screen.getByRole("dialog", { name: "Image preview" });
  assert.equal(dialog.querySelector(".image-lightbox-counter"), null);
  assert.equal(screen.queryByRole("button", { name: "Previous image" }), null);
  assert.equal(screen.queryByRole("button", { name: "Next image" }), null);
  fireEvent.keyDown(dialog, { key: "ArrowRight" });
  assert.equal(dialog.querySelector("img.image-lightbox-img").getAttribute("src"), "https://example.com/only.png");
});

test("closing the lightbox returns focus to the clicked picture", () => {
  renderTranscript();
  const trigger = document.querySelectorAll("[data-lightbox-item]")[1];
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = screen.getByRole("dialog", { name: "Image preview" });
  fireEvent.keyDown(dialog, { key: "Escape" });
  assert.equal(screen.queryByRole("dialog", { name: "Image preview" }), null);
  assert.equal(document.activeElement, trigger);
});

test("horizontal swipes step through the pictures", () => {
  renderTranscript();
  fireEvent.click(document.querySelectorAll("[data-lightbox-item]")[0]);
  const dialog = screen.getByRole("dialog", { name: "Image preview" });
  const viewport = dialog.querySelector(".image-lightbox-viewport");
  const swipe = (fromX, toX) => {
    fireEvent.touchStart(viewport, { touches: [{ clientX: fromX, clientY: 100 }] });
    fireEvent.touchEnd(viewport, { changedTouches: [{ clientX: toX, clientY: 100 }] });
  };

  swipe(200, 100);
  assert.equal(dialog.querySelector(".image-lightbox-counter").textContent, "2 / 4");
  swipe(100, 200);
  assert.equal(dialog.querySelector(".image-lightbox-counter").textContent, "1 / 4");
  swipe(200, 100);
  swipe(200, 100);
  swipe(200, 100);
  assert.equal(dialog.querySelector(".image-lightbox-counter").textContent, "4 / 4");
  swipe(200, 100);
  assert.equal(dialog.querySelector(".image-lightbox-counter").textContent, "4 / 4", "no wrap on swipe");
});

test("an image that fails to load shows a retry button and retries on click or online", () => {
  render(React.createElement(ClickableImage, { src: "/api/media/photo?thumb=1", alt: "photo" }));
  fireEvent.error(screen.getByAltText("photo"));
  assert.equal(screen.queryByAltText("photo"), null);
  const retry = screen.getByRole("button", { name: "Try again" });
  assert.match(retry.textContent, /Image unavailable/);
  fireEvent.click(retry);
  assert.equal(screen.getByAltText("photo").getAttribute("src"), "/api/media/photo?thumb=1");

  fireEvent.error(screen.getByAltText("photo"));
  assert.ok(screen.getByRole("button", { name: "Try again" }));
  act(() => { window.dispatchEvent(new Event("online")); });
  assert.equal(screen.getByAltText("photo").getAttribute("src"), "/api/media/photo?thumb=1");
});

test("Escape closes only the viewer from the body and at the first and last pictures", () => {
  const aborts = [];
  const onWindowKey = (event) => { if (event.key === "Escape") aborts.push(event.key); };
  window.addEventListener("keydown", onWindowKey);
  try {
    renderTranscript();
    const triggers = document.querySelectorAll("[data-lightbox-item]");
    (document.activeElement instanceof HTMLElement ? document.activeElement : document.body).blur();

    fireEvent.click(triggers[0]);
    let dialog = screen.getByRole("dialog", { name: "Image preview" });
    assert.equal(screen.getByRole("button", { name: "Previous image" }).getAttribute("aria-disabled"), "true");
    fireEvent.keyDown(document.body, { key: "ArrowRight" });
    assert.equal(dialog.querySelector(".image-lightbox-counter").textContent, "2 / 4");
    fireEvent.keyDown(document.body, { key: "Escape" });
    assert.equal(screen.queryByRole("dialog", { name: "Image preview" }), null);
    assert.deepEqual(aborts, []);

    fireEvent.click(triggers[3]);
    dialog = screen.getByRole("dialog", { name: "Image preview" });
    const next = screen.getByRole("button", { name: "Next image" });
    assert.equal(next.getAttribute("aria-disabled"), "true");
    next.focus();
    fireEvent.click(next);
    assert.equal(document.activeElement, next, "an arrow at the end does not drop focus to the body");
    assert.equal(dialog.querySelector(".image-lightbox-counter").textContent, "4 / 4");
    (document.activeElement instanceof HTMLElement ? document.activeElement : document.body).blur();
    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    assert.equal(dialog.querySelector(".image-lightbox-counter").textContent, "3 / 4");
    fireEvent.keyDown(document.body, { key: "Escape" });
    assert.equal(screen.queryByRole("dialog", { name: "Image preview" }), null);
    assert.deepEqual(aborts, []);
  } finally {
    window.removeEventListener("keydown", onWindowKey);
  }
});

test("a pinch-zoomed page does not switch pictures on swipe", () => {
  renderTranscript();
  fireEvent.click(document.querySelectorAll("[data-lightbox-item]")[0]);
  const dialog = screen.getByRole("dialog", { name: "Image preview" });
  const viewport = dialog.querySelector(".image-lightbox-viewport");
  const original = Object.getOwnPropertyDescriptor(window, "visualViewport");
  try {
    Object.defineProperty(window, "visualViewport", { configurable: true, value: { scale: 2 } });
    fireEvent.touchStart(viewport, { touches: [{ clientX: 200, clientY: 100 }] });
    fireEvent.touchEnd(viewport, { changedTouches: [{ clientX: 100, clientY: 100 }] });
    assert.equal(dialog.querySelector(".image-lightbox-counter").textContent, "1 / 4");

    Object.defineProperty(window, "visualViewport", { configurable: true, value: { scale: 1 } });
    fireEvent.touchStart(viewport, { touches: [{ clientX: 200, clientY: 100 }] });
    fireEvent.touchEnd(viewport, { changedTouches: [{ clientX: 100, clientY: 100 }] });
    assert.equal(dialog.querySelector(".image-lightbox-counter").textContent, "2 / 4");
  } finally {
    if (original) Object.defineProperty(window, "visualViewport", original);
    else delete window.visualViewport;
  }
});
