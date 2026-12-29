import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
import { readFile } from "node:fs/promises";
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react/pure.js");

const { ChatInput } = await import("./ChatInput.tsx");
const { stubDesktop, stubPhone } = await import("../tests/mobile-viewport.mjs");
const { COMPOSER_TEXTAREA_MAX_DEFAULT } = await import("../hooks/useSoftKeyboardOpen.ts");
const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");

const cleanups = [];
afterEach(() => {
  cleanup();
  while (cleanups.length > 0) cleanups.pop()();
  localStorage.clear();
});

function renderComposer(props = {}) {
  const view = render(React.createElement(ChatInput, {
    async onSend() { return { status: "accepted" }; },
    onAbort() {},
    onModelChange() {},
    model: { provider: "test", modelId: "model-1" },
    modelNameOverride: "Test model",
    onThinkingLevelChange() {},
    configuredThinkingLevel: "auto",
    fastModeSupported: true,
    onFastModeChange() {},
    onToolPresetChange() {},
    toolPreset: "default",
    isStreaming: false,
    ...props,
  }));
  return { view, toolbar: view.container.querySelector(".composer-toolbar") };
}

const names = (toolbar) => [...toolbar.querySelectorAll("button")].map((button) => button.getAttribute("aria-label") ?? button.textContent.trim());
const toolsBadge = (toolbar) => [...toolbar.querySelectorAll("button")].find((button) => button.textContent.startsWith("tools:"));

// ---- phone width ---------------------------------------------------------------

test("a phone's toolbar drops the tools badge and the expand button but keeps the everyday controls", () => {
  const phone = stubPhone();
  cleanups.push(() => phone.restore());
  const { toolbar } = renderComposer();
  assert.equal(toolsBadge(toolbar), undefined);
  assert.equal(within(toolbar).queryByRole("button", { name: "Expand editor" }), null);
  const row = names(toolbar);
  for (const wanted of [/^More actions$/, /^Change model: Test model$/, /^Change reasoning level: /, /^Fast$/, /^Start dictation$/, /Send/]) {
    assert.ok(row.some((name) => wanted.test(name)), `${wanted} stays in the row: ${row.join(" | ")}`);
  }
});

test("a phone still reaches the tool preset and the full-screen editor through the + menu", () => {
  const phone = stubPhone();
  cleanups.push(() => phone.restore());
  localStorage.setItem("omp-web:show-tools-control", "true");
  const presets = [];
  const { view, toolbar } = renderComposer({ onToolPresetChange: (preset) => presets.push(preset) });
  fireEvent.change(view.container.querySelector("textarea"), { target: { value: "draft survives" } });

  fireEvent.click(within(toolbar).getByRole("button", { name: "More actions" }));
  const menu = screen.getByRole("menu", { name: "More actions" });
  const items = within(menu).getAllByRole("menuitem").map((item) => item.textContent.trim());
  assert.ok(items.some((text) => text.startsWith("Tool preset")), `tools entry: ${items.join(" | ")}`);
  assert.ok(items.includes("Expand editor"), `expand entry: ${items.join(" | ")}`);

  fireEvent.click(within(menu).getByRole("menuitem", { name: /Tool preset/ }));
  fireEvent.click(within(menu).getByRole("menuitemradio", { name: "none" }));
  assert.deepEqual(presets, ["none"]);

  fireEvent.click(within(toolbar).getByRole("button", { name: "More actions" }));
  fireEvent.click(within(screen.getByRole("menu", { name: "More actions" })).getByRole("menuitem", { name: "Expand editor" }));
  assert.equal(screen.queryByRole("menu", { name: "More actions" }), null, "choosing it closes the menu");
  const dialog = screen.getByRole("dialog", { name: "Edit message" });
  assert.equal(dialog.querySelector("textarea").value, "draft survives", "the full-screen editor shares the draft");
});

test("a phone's primary action is an icon with its label kept for screen readers", () => {
  const phone = stubPhone();
  cleanups.push(() => phone.restore());
  const { view, toolbar } = renderComposer();
  const send = within(toolbar).getByRole("button", { name: "Send" });
  assert.ok(send.classList.contains("composer-primary-action"));
  const label = send.querySelector(".sr-only");
  assert.equal(label?.textContent, "Send");
  assert.equal([...send.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim() !== ""), false, "no visible text node");
  assert.ok(send.querySelector("svg"), "the arrow icon is what shows");

  view.rerender(React.createElement(ChatInput, {
    async onSend() { return { status: "accepted" }; },
    onAbort() {},
    isStreaming: true,
  }));
  const stop = within(view.container.querySelector(".composer-toolbar")).getByRole("button", { name: "Stop" });
  assert.equal(stop.querySelector(".sr-only")?.textContent, "Stop");
});

test("a phone caps the textarea through the keyboard variable, with a height-aware fallback", () => {
  const phone = stubPhone();
  cleanups.push(() => phone.restore());
  const { view } = renderComposer();
  assert.equal(
    view.container.querySelector("textarea").style.maxHeight,
    `var(--composer-textarea-max, ${COMPOSER_TEXTAREA_MAX_DEFAULT})`,
  );
});

test("a phone trims the composer's padding while the keyboard is up, and restores it after", () => {
  const phone = stubPhone();
  cleanups.push(() => phone.restore());
  const { view, toolbar } = renderComposer();
  const shell = view.container.querySelector(".chat-input-shell");
  assert.equal(shell.style.padding, "12px 12px 10px");
  assert.equal(toolbar.style.marginTop, "8px");

  const textarea = view.container.querySelector("textarea");
  act(() => textarea.focus());
  phone.resize(400);
  assert.equal(shell.style.padding, "8px 10px 6px");
  assert.equal(toolbar.style.marginTop, "4px");
  assert.equal(toolbar.style.paddingTop, "4px");

  act(() => textarea.blur());
  assert.equal(shell.style.padding, "12px 12px 10px");
  assert.equal(toolbar.style.marginTop, "8px");
});

test("a desktop composer never trims its padding, even with a keyboard laid over the window", () => {
  const desktop = stubDesktop();
  cleanups.push(() => desktop.restore());
  const { view } = renderComposer();
  act(() => view.container.querySelector("textarea").focus());
  desktop.resize(400, { layout: false });
  assert.equal(view.container.querySelector(".chat-input-shell").style.padding, "12px 12px 10px");
});

// ---- desktop -------------------------------------------------------------------

test("a desktop toolbar keeps the badge, the expand button and the labelled Send, as before", () => {
  const desktop = stubDesktop();
  cleanups.push(() => desktop.restore());
  localStorage.setItem("omp-web:show-tools-control", "true");
  const { view, toolbar } = renderComposer();
  assert.equal(toolsBadge(toolbar)?.textContent, "tools: default (4)");
  const expand = within(toolbar).getByRole("button", { name: "Expand editor" });
  assert.ok(toolbar.contains(expand));
  const send = within(toolbar).getByRole("button", { name: "Send" });
  assert.equal(send.querySelector(".sr-only"), null);
  assert.match(send.textContent, /Send/);
  assert.equal(view.container.querySelector("textarea").style.maxHeight, "200px");

  fireEvent.click(within(toolbar).getByRole("button", { name: "More actions" }));
  const items = within(screen.getByRole("menu", { name: "More actions" })).getAllByRole("menuitem").map((item) => item.textContent.trim());
  assert.equal(items.includes("Expand editor"), false, "desktop has the button instead");
  assert.ok(items.includes("Attach files"), "desktop keeps one attach entry");
  assert.equal(items.includes("Photos"), false);
  assert.equal(items.includes("Camera"), false);
  fireEvent.click(expand);
  act(() => {});
  assert.ok(screen.getByRole("dialog", { name: "Edit message" }));
});

test("the tools control is hidden by default, while a restricted preset still warns and can be restored", () => {
  const desktop = stubDesktop();
  cleanups.push(() => desktop.restore());
  const presets = [];
  const { view, toolbar } = renderComposer({
    onToolPresetChange: (preset) => presets.push(preset),
    toolPreset: "default",
    sessionToolPreset: "default",
    isNewSession: true,
  });
  assert.equal(toolsBadge(toolbar), undefined, "no badge by default");
  fireEvent.click(within(toolbar).getByRole("button", { name: "More actions" }));
  const items = within(screen.getByRole("menu", { name: "More actions" })).getAllByRole("menuitem").map((item) => item.textContent.trim());
  assert.equal(items.some((text) => text.startsWith("Tool preset")), false, "no tools entry by default");
  fireEvent.click(within(toolbar).getByRole("button", { name: "More actions" }));

  const banner = view.getByRole("status");
  assert.match(banner.textContent, /restricted|limited|Few tools|only/i);
  fireEvent.click(within(banner).getByRole("button", { name: /Restore full tools/ }));
  assert.deepEqual(presets, ["full"]);
});

test("turning the tools control setting on brings back the badge and the + menu entry", () => {
  const desktop = stubDesktop();
  cleanups.push(() => desktop.restore());
  localStorage.setItem("omp-web:show-tools-control", "true");
  const { toolbar } = renderComposer({ toolPreset: "default" });
  assert.equal(toolsBadge(toolbar)?.textContent, "tools: default (4)");
  fireEvent.click(within(toolbar).getByRole("button", { name: "More actions" }));
  const menu = screen.getByRole("menu", { name: "More actions" });
  assert.ok(within(menu).getByRole("menuitem", { name: /Tool preset/ }));
});

test("with the control on, the badge shows the preset and its tool count, preferring the session's spawn preset", () => {
  const desktop = stubDesktop();
  cleanups.push(() => desktop.restore());
  localStorage.setItem("omp-web:show-tools-control", "true");
  for (const [props, label] of [
    [{ toolPreset: "full" }, "tools: full"],
    [{ toolPreset: "default" }, "tools: default (4)"],
    [{ toolPreset: "none" }, "tools: none (0)"],
    [{ toolPreset: "default", sessionToolPreset: "full" }, "tools: full"],
    [{ toolPreset: "full", sessionToolPreset: "default" }, "tools: default (4)"],
  ]) {
    const { view, toolbar } = renderComposer(props);
    assert.equal(toolsBadge(toolbar)?.textContent, label, JSON.stringify(props));
    view.unmount();
  }
});

test("a phone's + menu attaches through Photos, Camera and Files with their own pickers", () => {
  const phone = stubPhone();
  cleanups.push(() => phone.restore());
  const { view, toolbar } = renderComposer();
  fireEvent.click(within(toolbar).getByRole("button", { name: "More actions" }));
  const menu = screen.getByRole("menu", { name: "More actions" });
  for (const name of ["Photos", "Camera", "Files"]) {
    const button = within(menu).getByRole("menuitem", { name });
    assert.ok(parseInt(button.style.minHeight, 10) >= 44, `${name} is at least 44 px high`);
  }
  const inputs = [...view.container.querySelectorAll('input[type="file"]')];
  const files = inputs.find((input) => input.getAttribute("accept") === "*/*");
  assert.ok(files, "Files keeps the general picker");
  assert.equal(files.multiple, true);
  const photos = inputs.find((input) => input.getAttribute("accept") === "image/*" && !input.hasAttribute("capture"));
  assert.ok(photos, "Photos has its own image picker without capture");
  assert.equal(photos.multiple, true);
  const camera = inputs.find((input) => input.getAttribute("accept") === "image/*" && input.getAttribute("capture") === "environment");
  assert.ok(camera, "Camera captures with the environment camera");
  assert.equal(camera.multiple, false);
});

// ---- stylesheet ----------------------------------------------------------------

test("the phone breakpoint sizes the icon-only primary action as a 40px target", () => {
  const phoneBlocks = css.split("@media (max-width: 640px) {").slice(1).map((chunk) => chunk.split(/\n\}\n/)[0]);
  const block = phoneBlocks.find((body) => /\.composer-primary-action\s*\{/.test(body));
  assert.ok(block, "a max-width: 640px block styles .composer-primary-action");
  const rule = block.match(/\.composer-primary-action\s*\{([^}]*)\}/)[1];
  assert.match(rule, /min-width:\s*40px/);
  assert.match(rule, /min-height:\s*40px/);
  assert.match(rule, /padding-inline:\s*0/);
});
