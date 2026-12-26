import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react/pure.js");

// SvgBlock parses inline SVG with the browser globals.
globalThis.DOMParser = window.DOMParser;
globalThis.XMLSerializer = window.XMLSerializer;
if (window.HTMLDialogElement) {
  if (!window.HTMLDialogElement.prototype.showModal) {
    window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute("open", ""); };
  }
  if (!window.HTMLDialogElement.prototype.close) {
    window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute("open"); };
  }
}
globalThis.ResizeObserver ??= class ResizeObserver { observe() {} unobserve() {} disconnect() {} };

const { ExtensionDialog } = await import("./ExtensionDialog.tsx");
const { WorkspaceFileContext } = await import("../lib/workspace-file-context.ts");

afterEach(cleanup);

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const fileSource = { hostId: "local", cwd: "/work", sessionId: SESSION_ID };

function renderForm(html, { attached = true, source = fileSource, requestId = 1 } = {}) {
  const responses = [];
  const view = render(React.createElement(
    WorkspaceFileContext.Provider,
    { value: source },
    React.createElement(ExtensionDialog, {
      request: { type: "ui_request", id: requestId, method: "formDialog", args: [html] },
      onRespond: (_request, value) => responses.push(value),
      attached,
    }),
  ));
  return { responses, view, container: view.container };
}

test("ask-form images resolve local paths through the file API and keep http(s) and image data URIs", () => {
  const { container, view } = renderForm(`<form>
    <p><img src="shots/badge.png" alt="Badge"></p>
    <p><img src="https://example.com/chart.png" alt="Chart"></p>
    <p><img src="data:image/png;base64,QUJD" alt="Inline"></p>
  </form>`);
  const images = container.querySelectorAll(".extension-form-image img");
  assert.equal(images.length, 3);
  assert.equal(images[0].getAttribute("src"), `/api/files/work/shots/badge.png?type=read&hostId=local&sessionId=${SESSION_ID}`);
  assert.equal(images[0].getAttribute("alt"), "Badge");
  assert.equal(images[1].getAttribute("src"), "https://example.com/chart.png");
  assert.equal(images[2].getAttribute("src"), "data:image/png;base64,QUJD");
  assert.equal(view.container.querySelectorAll(".extension-form-image .image-clickable").length, 3, "each image is a lightbox trigger");
});

test("ask-form images refuse non-image data URIs and unsafe schemes, showing alt and path", () => {
  const { container } = renderForm(`<form>
    <p><img src="data:text/html,<b>evil</b>" alt="Evil data"></p>
    <p><img src="javascript:alert(1)" alt="Script"></p>
  </form>`);
  assert.equal(container.querySelector("img"), null);
  assert.equal(container.querySelector(".image-clickable"), null);
  const fallbacks = container.querySelectorAll(".extension-form-image-fallback");
  assert.equal(fallbacks.length, 2);
  assert.match(fallbacks[0].textContent, /Evil data/);
  assert.match(fallbacks[0].textContent, /data:text\/html/);
  assert.match(fallbacks[1].textContent, /Script/);
  assert.match(fallbacks[1].textContent, /javascript:alert\(1\)/);
});

test("a form image that fails to load falls back to its alt text and path", () => {
  renderForm('<form><img src="https://example.com/missing.png" alt="Missing picture"></form>');
  const image = screen.getByRole("img", { name: "Missing picture" });
  fireEvent.error(image);
  assert.equal(screen.queryByRole("img", { name: "Missing picture" }), null);
  assert.ok(screen.getByText("Missing picture"));
  assert.ok(screen.getByText("https://example.com/missing.png"));
});

test("an image inside a label renders as a plain non-clickable image with a bounded height", () => {
  const { container } = renderForm('<form><label>Preview <img src="https://example.com/cat.png" alt="Cat"></label></form>');
  const image = container.querySelector("img.extension-form-label-image");
  assert.ok(image, "the pictured option shows its picture");
  assert.equal(image.getAttribute("src"), "https://example.com/cat.png");
  assert.equal(image.getAttribute("alt"), "Cat");
  assert.equal(container.querySelector(".image-clickable"), null, "no lightbox trigger inside a label");
  const label = container.querySelector("label");
  assert.equal(label.querySelector("button"), null);
  assert.match(label.textContent, /Preview/);
});

test("an inline svg renders safely as a theme-coloured image data URI, keeping entities valid", () => {
  document.documentElement.style.setProperty("--text", "rgb(1, 2, 3)");
  document.documentElement.style.setProperty("--text-muted", "rgb(4, 5, 6)");
  let container;
  try {
    ({ container } = renderForm(`<form><svg aria-label="Diagram" viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg">
      <script>alert(1)</script>
      <rect width="10" height="10" fill="var(--muted)" />
      <text>a&nbsp;b</text>
    </svg></form>`));
    const image = container.querySelector(".extension-form-image img");
    assert.ok(image, "inline svg rendered as an image");
    const src = image.getAttribute("src");
    assert.match(src, /^data:image\/svg\+xml;charset=utf-8,/);
    const svg = decodeURIComponent(src.slice("data:image/svg+xml;charset=utf-8,".length));
    assert.match(svg, /<svg/);
    assert.match(svg, /<rect/);
    assert.doesNotMatch(svg, /<script|alert\(1\)/);
    assert.doesNotMatch(svg, /var\(--/, "theme variables are resolved for the image document");
    assert.match(svg, /fill="rgb\(4, 5, 6\)"/);
    assert.match(svg, /color:rgb\(1, 2, 3\)/);
    assert.ok(svg.includes("a\u00a0b"), "non-breaking space survives XML serialization");
    assert.equal(image.getAttribute("alt"), "Diagram");
    // Never live SVG markup in the page.
    assert.equal(container.querySelector("svg"), null);
  } finally {
    document.documentElement.style.removeProperty("--text");
    document.documentElement.style.removeProperty("--text-muted");
  }
});

test("a mermaid pre renders through the existing MermaidBlock instead of raw text", () => {
  const html = (form) => renderToStaticMarkup(React.createElement(
    WorkspaceFileContext.Provider,
    { value: fileSource },
    React.createElement(ExtensionDialog, {
      request: { type: "ui_request", id: 9, method: "formDialog", args: [form] },
      onRespond: () => {},
      attached: true,
    }),
  ));
  const marked = html('<form><pre class="mermaid">flowchart LR\n  a --> b</pre></form>');
  assert.match(marked, /mermaid-block/);
  assert.doesNotMatch(marked, /<pre class="mermaid"/);
  const fenced = html('<form><pre><code class="language-mermaid">flowchart LR\n  c --> d</code></pre></form>');
  assert.match(fenced, /mermaid-block/);
});

test("the lightbox opens above the ask dialog and Escape closes it without cancelling the ask", () => {
  const { responses } = renderForm('<form><img src="https://example.com/chart.png" alt="Chart"></form>', { attached: false });
  const ask = screen.getByRole("dialog", { name: "Questions from the agent" });
  assert.ok(ask);
  fireEvent.click(screen.getByRole("button", { name: "Open image preview: Chart" }));
  const viewer = screen.getByRole("dialog", { name: "Image preview" });
  assert.equal(viewer.parentElement, document.body, "the lightbox is a native modal dialog in the top layer");
  // A modal dialog is open: document Escape must not close the ask behind it.
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.ok(screen.getByRole("dialog", { name: "Questions from the agent" }), "the ask is still open");
  assert.deepEqual(responses, [], "no cancel was sent");
  fireEvent.keyDown(viewer, { key: "Escape" });
  assert.equal(screen.queryByRole("dialog", { name: "Image preview" }), null, "the lightbox closed");
  assert.ok(screen.getByRole("dialog", { name: "Questions from the agent" }), "the ask stays open");
  assert.deepEqual(responses, []);
});

test("without a lightbox, Escape cancels the ask as before", () => {
  const responses = [];
  render(React.createElement(
    WorkspaceFileContext.Provider,
    { value: fileSource },
    React.createElement(ExtensionDialog, {
      request: { type: "ui_request", id: 5, method: "formDialog", args: ["<form><p>Hello</p></form>"] },
      onRespond: (_request, value) => responses.push(value),
      attached: false,
    }),
  ));
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.deepEqual(responses, [undefined]);
});
