import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, before, beforeEach } from "node:test";
import React from "react";
const { act, cleanup, render } = await import("@testing-library/react/pure.js");

// The same specifiers as AppWorker's own imports: on Windows a relative path can load a second copy of a module, whose
// toast manager and worker state the rendered component never sees.
const { ToastProvider, toast } = await import("@/components/ui/toast");
const { AppWorker } = await import("@/components/AppWorker");
const { resetAppWorkerForTests } = await import("@/lib/app-worker");
const { resetPwaInstallForTests } = await import("@/hooks/usePwa");

const previousWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
const previousSecure = Object.getOwnPropertyDescriptor(window, "isSecureContext");
const INSTALL_DISMISSED_KEY = "pwa.installDismissed";
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

function fakeWorker(state) {
  const worker = Object.assign(new EventTarget(), { state, posted: [], postMessage: (message) => worker.posted.push(message) });
  worker.become = (next) => {
    worker.state = next;
    worker.dispatchEvent(new Event("statechange"));
  };
  return worker;
}

let reloads;
let registers;
let serviceWorker;

/** Registers a fake worker registration with the given slots; the page sees whatever it holds at registration. */
function installWorker({ active = fakeWorker("activated"), waiting = null, installing = null } = {}) {
  const registration = Object.assign(new EventTarget(), { active, waiting, installing, update: async () => registration });
  registers = [];
  serviceWorker = Object.assign(new EventTarget(), {
    register: async (...args) => {
      registers.push(args);
      return registration;
    },
  });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: serviceWorker });
  return registration;
}

const mount = async () => {
  render(React.createElement(React.Fragment, null, React.createElement(ToastProvider, null), React.createElement(AppWorker, null)));
  await settle();
};
const card = () => document.querySelector(".toast-card");
const shown = () => Boolean(card()) && !card().hasAttribute("data-ending-style");
const button = (label) => [...document.querySelectorAll(".toast-card button")].find((candidate) => candidate.textContent === label);
const press = (label) => act(async () => { button(label).click(); });

/** The browser's install offer. */
function offerInstall(prompt = async () => {}) {
  const event = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), { prompt, userChoice: Promise.resolve({ outcome: "accepted" }) });
  act(() => { window.dispatchEvent(event); });
  return event;
}

before(() => {
  window.Element.prototype.setPointerCapture = () => {};
});

beforeEach(() => {
  reloads = 0;
  localStorage.clear();
  resetAppWorkerForTests();
  resetPwaInstallForTests();
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  Object.defineProperty(globalThis, "location", { configurable: true, value: { reload: () => { reloads += 1; } } });
  installWorker();
});

afterEach(() => {
  act(() => toast.close());
  cleanup();
  resetAppWorkerForTests();
  resetPwaInstallForTests();
  if (previousWorker) Object.defineProperty(navigator, "serviceWorker", previousWorker);
  else delete navigator.serviceWorker;
  if (previousSecure) Object.defineProperty(window, "isSecureContext", previousSecure);
  else delete window.isSecureContext;
  delete globalThis.location;
  delete window.matchMedia;
});

test("the worker is registered at app start, and nothing is shown while no update waits", async () => {
  await mount();
  assert.deepEqual(registers, [["/sw.js", { scope: "/" }]]);
  assert.equal(card(), null);
});

test("the first install of the worker is not offered as an update", async () => {
  const registration = installWorker({ active: null });
  await mount();
  const first = fakeWorker("installing");
  registration.installing = first;
  await act(async () => { registration.dispatchEvent(new Event("updatefound")); });
  registration.installing = null;
  registration.waiting = first;
  await act(async () => { first.become("installed"); });
  assert.equal(card(), null);
});

test("a worker that finished installing is offered as 'A new version is ready' with Reload and Not now", async () => {
  const registration = installWorker();
  await mount();
  const next = fakeWorker("installing");
  registration.installing = next;
  await act(async () => { registration.dispatchEvent(new Event("updatefound")); });
  assert.equal(card(), null, "still downloading");
  registration.installing = null;
  registration.waiting = next;
  await act(async () => { next.become("installed"); });
  assert.equal(shown(), true);
  assert.match(card().textContent, /A new version is ready/);
  assert.deepEqual([...document.querySelectorAll(".toast-card button:not(.toast-close-button)")].map((candidate) => candidate.textContent), ["Reload", "Not now"]);
});

test("an update already waiting at app start is offered, and nothing happens until Reload is clicked", async () => {
  const waiting = fakeWorker("installed");
  installWorker({ waiting });
  await mount();
  assert.equal(shown(), true);
  await settle();
  assert.deepEqual(waiting.posted, [], "showing the offer asks nothing of the worker");
  assert.equal(reloads, 0, "and never reloads by itself");

  await press("Reload");
  assert.deepEqual(waiting.posted, [{ type: "SKIP_WAITING" }]);
  assert.equal(reloads, 0, "the reload waits for the new worker to take over");
  await act(async () => { serviceWorker.dispatchEvent(new Event("controllerchange")); });
  assert.equal(reloads, 1);
});

test("Not now closes the offer without touching the worker, and it stays closed for that update", async () => {
  const waiting = fakeWorker("installed");
  const registration = installWorker({ waiting });
  await mount();
  await press("Not now");
  assert.equal(shown(), false);
  assert.deepEqual(waiting.posted, []);
  assert.equal(reloads, 0);
  // The registration reports the same waiting worker again (any statechange does): still dismissed.
  await act(async () => { registration.dispatchEvent(new Event("updatefound")); });
  assert.equal(shown(), false);
});

test("a newer update after a dismissed one is offered again", async () => {
  const waiting = fakeWorker("installed");
  const registration = installWorker({ waiting });
  await mount();
  await press("Not now");
  const newest = fakeWorker("installing");
  registration.installing = newest;
  await act(async () => { registration.dispatchEvent(new Event("updatefound")); });
  registration.installing = null;
  registration.waiting = newest;
  await act(async () => {
    waiting.become("redundant");
    newest.become("installed");
  });
  assert.equal(shown(), true);
});

test("the offer goes away when the update was applied from another tab", async () => {
  const waiting = fakeWorker("installed");
  const registration = installWorker({ waiting });
  await mount();
  assert.equal(shown(), true);
  registration.waiting = null;
  registration.active = waiting;
  await act(async () => { waiting.become("activated"); });
  assert.equal(shown(), false);
});

test("the install offer is made only after beforeinstallprompt, replaces the browser's own prompt, and installs from a click", async () => {
  await mount();
  assert.equal(card(), null, "no offer without the browser's event");
  let prompted = 0;
  const event = offerInstall(async () => { prompted += 1; });
  await settle();
  assert.equal(event.defaultPrevented, true);
  assert.equal(shown(), true);
  assert.match(card().textContent, /Install app/);
  assert.equal(prompted, 0, "showing the offer does not prompt");
  await press("Install");
  assert.equal(prompted, 1);
  await settle();
  assert.equal(shown(), false);
});

test("closing the install offer, however it is closed, makes it a one-time offer", async () => {
  await mount();
  offerInstall();
  await settle();
  assert.equal(localStorage.getItem(INSTALL_DISMISSED_KEY), null);
  await press("Not now");
  assert.notEqual(localStorage.getItem(INSTALL_DISMISSED_KEY), null);
  offerInstall();
  await settle();
  assert.equal(shown(), false, "the browser offering again does not repeat the toast");

  cleanup();
  resetPwaInstallForTests();
  await mount();
  offerInstall();
  await settle();
  assert.equal(shown(), false, "nor does the next page load");
});

test("the close button of the install offer also dismisses it for good", async () => {
  await mount();
  offerInstall();
  await settle();
  await act(async () => { card().querySelector(".toast-close-button").click(); });
  assert.notEqual(localStorage.getItem(INSTALL_DISMISSED_KEY), null);
});

test("inside the installed app there is no install offer", async () => {
  window.matchMedia = (query) => ({ matches: query === "(display-mode: standalone)", addEventListener() {}, removeEventListener() {} });
  await mount();
  offerInstall();
  await settle();
  assert.equal(card(), null);
});

test("the offers are the only UI: AppWorker renders nothing itself", async () => {
  const { container } = render(React.createElement(AppWorker, null));
  assert.equal(container.innerHTML, "");
});
