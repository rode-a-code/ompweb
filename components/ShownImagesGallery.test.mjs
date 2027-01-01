import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
const { cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react/pure.js");

if (window.HTMLDialogElement) {
  if (!window.HTMLDialogElement.prototype.showModal) {
    window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute("open", ""); };
  }
  if (!window.HTMLDialogElement.prototype.close) {
    window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute("open"); };
  }
}
globalThis.ResizeObserver ??= class ResizeObserver { observe() {} unobserve() {} disconnect() {} };

const { ShownImagesGallery, useSessionShownImages, formatShownImageTime, mergeShownImages } = await import("./ShownImagesGallery.tsx");

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function item({ id, name, src, timestamp, caption, groupCaption, width = 100, height = 50 }) {
  return {
    src, name, width, height,
    ...(caption ? { caption } : {}),
    ...(groupCaption ? { groupCaption } : {}),
    entryId: `${id}-call`,
    toolCallId: id,
    timestamp,
  };
}

function contextFor(entries) {
  const messages = [];
  const entryIds = [];
  for (const entry of entries) {
    messages.push({
      role: "assistant",
      timestamp: entry.timestamp,
      content: [{
        type: "toolCall",
        toolCallId: entry.toolCallId,
        toolName: "show_image",
        input: { path: entry.name, ...(entry.caption ? { captions: [entry.caption] } : {}), ...(entry.groupCaption ? { caption: entry.groupCaption } : {}) },
      }],
    });
    entryIds.push(`${entry.toolCallId}-call`);
    messages.push({
      role: "toolResult",
      toolCallId: entry.toolCallId,
      toolName: "show_image",
      timestamp: entry.timestamp,
      content: [
        { type: "text", text: `Shown to the user: ${entry.name} (${entry.width}x${entry.height})` },
        { type: "image", url: entry.src },
      ],
    });
    entryIds.push(`${entry.toolCallId}-result`);
  }
  return new Response(JSON.stringify({ context: { messages, entryIds } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

// An older call with a shared caption only, one with its own caption for the image, and one without any.
const first = item({ id: "c1", name: "first.png", src: "/api/media/first", timestamp: Date.UTC(2026, 0, 1, 9, 15), groupCaption: "First" });
const second = item({ id: "c2", name: "second.png", src: "/api/media/second", timestamp: Date.UTC(2026, 0, 2, 10, 30), caption: "Second image", groupCaption: "Both charts", width: 640, height: 480 });
const older = item({ id: "c0", name: "older.png", src: "/api/media/older", timestamp: Date.UTC(2025, 11, 30, 8, 0) });
const live = item({ id: "c3", name: "live.png", src: "/api/media/live", timestamp: Date.UTC(2026, 0, 3, 11, 0) });

test("the grid names an image by its own caption, else the shared one, else its file name", async () => {
  globalThis.fetch = async () => contextFor([]);
  render(React.createElement(ShownImagesGallery, { open: true, sessionId: "session-1", loadedImages: [second, first, live], onClose: () => {} }));
  const dialog = screen.getByRole("dialog", { name: "Shown images" });
  assert.deepEqual([...dialog.querySelectorAll(".shown-gallery-caption")].map((node) => node.textContent), ["Second image", "First", "live.png"]);
  assert.deepEqual([...dialog.querySelectorAll("img")].map((img) => img.getAttribute("alt")), ["second.png", "first.png", "live.png"], "the picture's name stays its alt text");
  await waitFor(() => assert.equal(screen.queryByRole("status"), null));
});

test("the gallery lists images with captions and times and opens the lightbox through all of them", async () => {
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return contextFor([first, second]);
  };
  let closed = 0;
  render(React.createElement(ShownImagesGallery, {
    open: true,
    sessionId: "session-1",
    loadedImages: [second, first],
    onClose: () => { closed += 1; },
  }));
  const dialog = await screen.findByRole("dialog", { name: "Shown images" });
  await waitFor(() => assert.equal(requests.length, 1));
  assert.match(requests[0], /\/api\/sessions\/session-1\/context\?/);
  assert.match(requests[0], /includePreCompaction=1/);
  assert.match(requests[0], /deferMedia=1/);
  assert.match(requests[0], /deferBodies=1/);
  assert.match(requests[0], /shown=1/);
  assert.match(dialog.textContent, /2 in this session/);
  const opens = screen.getAllByRole("button", { name: /^Open image:/ });
  assert.deepEqual(opens.map((button) => button.getAttribute("aria-label")), [
    "Open image: second.png",
    "Open image: first.png",
  ]);
  assert.match(dialog.textContent, /Second image/);
  assert.match(dialog.textContent, /First/);
  assert.equal(dialog.querySelectorAll("time").length, 2);
  assert.equal(dialog.querySelectorAll("time")[0].getAttribute("dateTime"), new Date(second.timestamp).toISOString());

  fireEvent.click(opens[1]);
  const viewer = await screen.findByRole("dialog", { name: "Image preview" });
  assert.equal(viewer.querySelector("img.image-lightbox-img").getAttribute("src"), "/api/media/first");
  assert.equal(viewer.querySelector(".image-lightbox-counter").textContent, "2 / 2");
  // The captions travel with the gallery's items: the toolbar names the picture, the bar under it carries the captions.
  assert.equal(viewer.querySelector(".image-lightbox-title").textContent, "first.png");
  assert.equal(viewer.querySelector(".image-lightbox-caption-own"), null);
  assert.equal(viewer.querySelector(".image-lightbox-caption-group").textContent, "First");
  const next = screen.getByRole("button", { name: "Next image" });
  assert.equal(next.getAttribute("aria-disabled"), "true", "no wrap at the last image");
  fireEvent.click(next);
  assert.equal(viewer.querySelector("img.image-lightbox-img").getAttribute("src"), "/api/media/first");
  assert.equal(viewer.querySelector(".image-lightbox-counter").textContent, "2 / 2");
  fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
  assert.equal(viewer.querySelector("img.image-lightbox-img").getAttribute("src"), "/api/media/second");
  assert.equal(viewer.querySelector(".image-lightbox-counter").textContent, "1 / 2");
  assert.equal(viewer.querySelector(".image-lightbox-caption-own").textContent, "Second image");
  assert.equal(viewer.querySelector(".image-lightbox-caption-group").textContent, "Both charts");

  fireEvent.keyDown(viewer, { key: "Escape" });
  assert.equal(screen.queryByRole("dialog", { name: "Image preview" }), null);
  assert.ok(screen.getByRole("dialog", { name: "Shown images" }));
  assert.equal(closed, 0);

  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await waitFor(() => assert.equal(closed, 1));
});

test("the open viewer keeps its frozen image list when new images arrive", async () => {
  globalThis.fetch = async () => contextFor([first, second]);
  function Host({ loaded }) {
    return React.createElement(ShownImagesGallery, { open: true, sessionId: "session-1", loadedImages: loaded, onClose: () => {} });
  }
  const view = render(React.createElement(Host, { loaded: [second, first] }));
  await screen.findByRole("dialog", { name: "Shown images" });
  fireEvent.click(screen.getByRole("button", { name: "Open image: second.png" }));
  const viewer = await screen.findByRole("dialog", { name: "Image preview" });
  assert.equal(viewer.querySelector(".image-lightbox-counter").textContent, "1 / 2");

  view.rerender(React.createElement(Host, { loaded: [live, second, first] }));
  assert.equal(viewer.querySelector("img.image-lightbox-img").getAttribute("src"), "/api/media/second");
  assert.equal(viewer.querySelector(".image-lightbox-counter").textContent, "1 / 2", "the open viewer keeps its frozen list");
  fireEvent.keyDown(viewer, { key: "Escape" });
  assert.equal(screen.getAllByRole("button", { name: /^Open image:/ }).length, 3, "the gallery itself sees the new image");
});

test("opening fetches the full history once, merges older images, and shows a loading state", async () => {
  let resolveFetch;
  const requests = [];
  globalThis.fetch = (url) => {
    requests.push(String(url));
    return new Promise((resolve) => { resolveFetch = resolve; });
  };
  render(React.createElement(ShownImagesGallery, {
    open: true,
    sessionId: "session-1",
    loadedImages: [live, second],
    onClose: () => {},
  }));
  await screen.findByRole("dialog", { name: "Shown images" });
  assert.equal(requests.length, 1);
  assert.ok(screen.getByRole("status"), "loading state while the full history is read");
  assert.equal(screen.getAllByRole("button", { name: /^Open image:/ }).length, 2, "loaded images show while loading");
  resolveFetch(contextFor([older, second, live]));
  await waitFor(() => assert.equal(screen.queryByRole("status"), null));
  assert.deepEqual(screen.getAllByRole("button", { name: /^Open image:/ }).map((button) => button.getAttribute("aria-label")), [
    "Open image: live.png",
    "Open image: second.png",
    "Open image: older.png",
  ]);
  assert.match(screen.getByRole("dialog").textContent, /3 in this session/);
});

test("a failed refresh keeps the list that was already shown", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return contextFor([older, second]);
    throw new Error("offline");
  };
  function Host({ open }) {
    return React.createElement(ShownImagesGallery, { open, sessionId: "session-1", loadedImages: [second], onClose: () => {} });
  }
  const view = render(React.createElement(Host, { open: true }));
  await waitFor(() => assert.equal(screen.getAllByRole("button", { name: /^Open image:/ }).length, 2));
  view.rerender(React.createElement(Host, { open: false }));
  view.rerender(React.createElement(Host, { open: true }));
  await waitFor(() => assert.equal(calls, 2));
  await waitFor(() => assert.equal(screen.queryByRole("status"), null));
  assert.deepEqual(screen.getAllByRole("button", { name: /^Open image:/ }).map((button) => button.getAttribute("aria-label")), [
    "Open image: second.png",
    "Open image: older.png",
  ]);
});

test("the hook fetches only while open, once per open, and merges loaded images with full history", async () => {
  let calls = 0;
  let resolveFetch;
  globalThis.fetch = () => {
    calls += 1;
    return new Promise((resolve) => { resolveFetch = resolve; });
  };
  let state;
  function Probe({ open, loaded }) {
    state = useSessionShownImages("session-1", open, loaded);
    return null;
  }
  const view = render(React.createElement(Probe, { open: false, loaded: [second] }));
  assert.equal(calls, 0, "closed: no fetch");
  assert.deepEqual(state.images.map((entry) => entry.name), ["second.png"]);
  assert.equal(state.loading, false);

  view.rerender(React.createElement(Probe, { open: true, loaded: [second] }));
  assert.equal(calls, 1, "opening fetches once");
  assert.equal(state.loading, true);
  await React.act(async () => { resolveFetch(contextFor([older, second, live])); });
  assert.equal(state.loading, false);
  assert.deepEqual(state.images.map((entry) => entry.name), ["second.png", "live.png", "older.png"]);

  view.rerender(React.createElement(Probe, { open: true, loaded: [live, second] }));
  assert.equal(calls, 1, "loaded messages changing does not refetch");
  assert.deepEqual(state.images.map((entry) => entry.name), ["live.png", "second.png", "older.png"]);
  view.rerender(React.createElement(Probe, { open: false, loaded: [live, second] }));
  assert.deepEqual(mergeShownImages([live], [live, second]), [live, second]);
});

test("the gallery shows an empty state and its close button", async () => {
  globalThis.fetch = async () => contextFor([]);
  let closed = 0;
  render(React.createElement(ShownImagesGallery, {
    open: true,
    sessionId: "session-1",
    loadedImages: [],
    onClose: () => { closed += 1; },
  }));
  await screen.findByRole("dialog", { name: "Shown images" });
  await waitFor(() => assert.match(screen.getByRole("dialog").textContent, /No images have been shown/));
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  assert.equal(closed, 1);
});

test("formatShownImageTime is empty for no timestamp and stable for a fixed time", () => {
  assert.equal(formatShownImageTime(null, "en"), "");
  assert.ok(formatShownImageTime(second.timestamp, "en").length > 0);
});
