import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";

const { APP_UPDATE_CHECK_INTERVAL_MS, PAGE_VERSION, PAGE_VERSION_CHECK_INTERVAL_MS, applyAppUpdate, checkForAppUpdate, checkPageVersion, ensureAppWorker, readAppUpdate, reloadAppFromServer, resetAppWorkerForTests, subscribeAppUpdate } = await import("./app-worker.ts");

const previousWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
const previousSecure = Object.getOwnPropertyDescriptor(window, "isSecureContext");
const previousFetch = globalThis.fetch;
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A worker as the page sees it: its state changes are statechange events. */
function fakeWorker(state) {
  const worker = Object.assign(new EventTarget(), { state, posted: [], postMessage: (message) => worker.posted.push(message) });
  worker.become = (next) => {
    worker.state = next;
    worker.dispatchEvent(new Event("statechange"));
  };
  return worker;
}

/** What the page can see of a registration: the three worker slots, update(), and updatefound. */
function fakeRegistration({ active = null, waiting = null, installing = null } = {}) {
  const registration = Object.assign(new EventTarget(), { active, waiting, installing, updates: 0 });
  registration.update = async () => {
    registration.updates += 1;
    return registration;
  };
  return registration;
}

/** An update downloads (installing), finishes installing (waiting) and, at the end, takes over (active). */
const startInstall = (registration, worker) => {
  registration.installing = worker;
  registration.dispatchEvent(new Event("updatefound"));
};
const finishInstall = (registration, worker) => {
  registration.installing = null;
  registration.waiting = worker;
  worker.become("installed");
};
const activate = (registration, worker) => {
  registration.waiting = null;
  registration.active = worker;
  worker.become("activating");
  worker.become("activated");
};

let reloads;
let registers;
let serviceWorker;
let cacheNames;

function install(registration = fakeRegistration({ active: fakeWorker("activated") })) {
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

beforeEach(() => {
  globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
  cacheNames = ["ompweb-shell-0a1b2c3d4e5f"];
  Object.defineProperty(globalThis, "caches", { configurable: true, value: { keys: async () => cacheNames } });
  reloads = 0;
  resetAppWorkerForTests();
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  Object.defineProperty(globalThis, "location", { configurable: true, value: { reload: () => { reloads += 1; } } });
});

afterEach(() => {
  globalThis.fetch = previousFetch;
  resetAppWorkerForTests();
  if (previousWorker) Object.defineProperty(navigator, "serviceWorker", previousWorker);
  else delete navigator.serviceWorker;
  if (previousSecure) Object.defineProperty(window, "isSecureContext", previousSecure);
  else delete window.isSecureContext;
  delete globalThis.location;
  delete globalThis.caches;
});

test("the worker is registered once for concurrent callers, with the scope and options the outbox tests pin", async () => {
  const registration = install();
  const [a, b] = await Promise.all([ensureAppWorker(), ensureAppWorker()]);
  assert.equal(a, registration);
  assert.equal(b, registration);
  assert.deepEqual(registers, [["/sw.js", { scope: "/" }]]);
});

test("without service workers or a secure context there is nothing to register", async () => {
  install();
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: false });
  assert.equal(await ensureAppWorker(), null);
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  delete navigator.serviceWorker;
  assert.equal(await ensureAppWorker(), null);
  assert.deepEqual(registers, []);
});

test("a refused registration is null and the next call tries again", async () => {
  const registration = install();
  const register = serviceWorker.register;
  serviceWorker.register = async () => {
    throw new Error("offline");
  };
  assert.equal(await ensureAppWorker(), null);
  serviceWorker.register = register;
  assert.equal(await ensureAppWorker(), registration);
});

test("the first install is not an update", async () => {
  const registration = install(fakeRegistration());
  let heard = 0;
  subscribeAppUpdate(() => { heard += 1; });
  await ensureAppWorker();
  const first = fakeWorker("installing");
  startInstall(registration, first);
  finishInstall(registration, first);
  await flush();
  assert.equal(readAppUpdate(), null, "nothing is active yet, so nothing is being replaced");
  activate(registration, first);
  await flush();
  assert.equal(readAppUpdate(), null);
  assert.equal(heard, 0);
});

test("a worker that finishes installing beside an active one is the update, and it is gone once it takes over", async () => {
  const registration = install(fakeRegistration({ active: fakeWorker("activated") }));
  let heard = 0;
  subscribeAppUpdate(() => { heard += 1; });
  await ensureAppWorker();
  assert.equal(readAppUpdate(), null);

  const next = fakeWorker("installing");
  startInstall(registration, next);
  await flush();
  assert.equal(readAppUpdate(), null, "still downloading: nothing to offer yet");
  finishInstall(registration, next);
  await flush();
  assert.equal(readAppUpdate(), next);
  assert.equal(heard, 1);

  activate(registration, next);
  assert.equal(readAppUpdate(), null, "applied elsewhere (another tab): the offer is withdrawn");
  assert.equal(heard, 2);
});

test("an update that was already waiting when the page started is offered at once", async () => {
  const waiting = fakeWorker("installed");
  install(fakeRegistration({ active: fakeWorker("activated"), waiting }));
  await ensureAppWorker();
  await flush();
  assert.equal(readAppUpdate(), waiting);
});

test("a newer version replaces the waiting one in the offer", async () => {
  const waiting = fakeWorker("installed");
  const registration = install(fakeRegistration({ active: fakeWorker("activated"), waiting }));
  await ensureAppWorker();
  await flush();
  const newest = fakeWorker("installing");
  startInstall(registration, newest);
  waiting.become("redundant");
  finishInstall(registration, newest);
  await flush();
  assert.equal(readAppUpdate(), newest);
});

test("a worker that takes over by itself (nothing was cached before it) is not an update, at any moment", async () => {
  cacheNames = ["another-app", "ompweb-assets-000000000000"];
  const registration = install(fakeRegistration({ active: fakeWorker("activated") }));
  let heard = 0;
  subscribeAppUpdate(() => { heard += 1; });
  await ensureAppWorker();
  const next = fakeWorker("installing");
  startInstall(registration, next);
  finishInstall(registration, next);
  await flush();
  assert.equal(readAppUpdate(), null, "the push-only worker upgraded to the first caching one");
  activate(registration, next);
  await flush();
  assert.equal(readAppUpdate(), null);
  assert.equal(heard, 0, "no offer ever appeared, not even for an instant");
  assert.equal(reloads, 0, "and nothing reloads the page");
});

test("a waiting worker is not offered when it activated while the cache was being read", async () => {
  const waiting = fakeWorker("installed");
  const registration = install(fakeRegistration({ active: fakeWorker("activated"), waiting }));
  let release;
  Object.defineProperty(globalThis, "caches", { configurable: true, value: { keys: () => new Promise((resolve) => { release = () => resolve(cacheNames); }) } });
  await ensureAppWorker();
  activate(registration, waiting);
  release();
  await flush();
  assert.equal(readAppUpdate(), null);
});

test("without a working Cache API nothing is offered", async () => {
  install(fakeRegistration({ active: fakeWorker("activated"), waiting: fakeWorker("installed") }));
  Object.defineProperty(globalThis, "caches", { configurable: true, value: { keys: async () => { throw new DOMException("denied", "SecurityError"); } } });
  await ensureAppWorker();
  await flush();
  assert.equal(readAppUpdate(), null);
  delete globalThis.caches;
  resetAppWorkerForTests();
  await ensureAppWorker();
  await flush();
  assert.equal(readAppUpdate(), null);
});

test("the tab that asks for the update reloads only once the new worker controls it", async () => {
  const waiting = fakeWorker("installed");
  install(fakeRegistration({ active: fakeWorker("activated"), waiting }));
  await ensureAppWorker();
  const applied = applyAppUpdate();
  assert.deepEqual(waiting.posted, [{ type: "SKIP_WAITING" }]);
  assert.equal(reloads, 0, "asking is not reloading");
  await flush();
  assert.equal(reloads, 0);
  serviceWorker.dispatchEvent(new Event("controllerchange"));
  await applied;
  assert.equal(reloads, 1);
  serviceWorker.dispatchEvent(new Event("controllerchange"));
  assert.equal(reloads, 1, "one reload per request");
});

test("asking twice asks the worker once", async () => {
  const waiting = fakeWorker("installed");
  install(fakeRegistration({ active: fakeWorker("activated"), waiting }));
  await ensureAppWorker();
  const first = applyAppUpdate();
  const second = applyAppUpdate();
  assert.equal(first, second);
  assert.equal(waiting.posted.length, 1);
  serviceWorker.dispatchEvent(new Event("controllerchange"));
  await first;
  assert.equal(reloads, 1);
});

test("a tab that never asked does not reload when the worker changes under it", async () => {
  install(fakeRegistration({ active: fakeWorker("activated"), waiting: fakeWorker("installed") }));
  await ensureAppWorker();
  serviceWorker.dispatchEvent(new Event("controllerchange"));
  await flush();
  assert.equal(reloads, 0);
});

test("with nothing waiting any more, asking just reloads", async () => {
  install(fakeRegistration({ active: fakeWorker("activated") }));
  await ensureAppWorker();
  await applyAppUpdate();
  assert.equal(reloads, 1);
});

test("a tab that becomes visible asks for a newer worker, at most once an hour", async (t) => {
  const registration = install();
  await ensureAppWorker();
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const show = (state) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    document.dispatchEvent(new Event("visibilitychange"));
  };
  t.after(() => delete document.visibilityState);

  show("hidden");
  await flush();
  assert.equal(registration.updates, 0, "hiding the tab asks nothing");
  show("visible");
  await flush();
  assert.equal(registration.updates, 1);
  now += APP_UPDATE_CHECK_INTERVAL_MS - 1;
  show("visible");
  await flush();
  assert.equal(registration.updates, 1, "within the hour");
  now += 1;
  show("visible");
  await flush();
  assert.equal(registration.updates, 2);
});

test("a failed update check is swallowed and counts towards the hour", async (t) => {
  const registration = install();
  await ensureAppWorker();
  registration.update = async () => {
    registration.updates += 1;
    throw new TypeError("Failed to fetch");
  };
  t.mock.method(Date, "now", () => 5_000_000);
  await checkForAppUpdate();
  await checkForAppUpdate();
  assert.equal(registration.updates, 1);
});

test("before any registration there is nothing to check", async () => {
  install();
  await checkForAppUpdate();
  assert.deepEqual(registers, []);
});

test("a page whose code is another version than the server is an update, and asking for it reloads", async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  let version = PAGE_VERSION;
  let asked = 0;
  globalThis.fetch = async (url) => {
    assert.equal(url, "/api/app-info");
    asked += 1;
    return Response.json({ version });
  };
  let heard = 0;
  subscribeAppUpdate(() => { heard += 1; });
  await checkPageVersion();
  assert.equal(readAppUpdate(), null, "the same version is nothing to offer");

  version = "99.0.0";
  await checkPageVersion();
  assert.equal(asked, 1, "within the interval the server is not asked again");
  now += PAGE_VERSION_CHECK_INTERVAL_MS;
  await checkPageVersion();
  assert.equal(readAppUpdate(), "page");
  assert.equal(heard, 1);
  await applyAppUpdate();
  assert.equal(reloads, 1);
});

test("no answer or a signed-out one says nothing about the version, and offline is asked again at once", async () => {
  await checkPageVersion();
  assert.equal(readAppUpdate(), null);
  let asked = 0;
  globalThis.fetch = async () => {
    asked += 1;
    return Response.json({ error: "password_required" }, { status: 401 });
  };
  await checkPageVersion();
  assert.equal(asked, 1);
  assert.equal(readAppUpdate(), null);
});

test("a forced reload takes the newest worker, keeps the offline copy, then reloads", async () => {
  const registration = install();
  await ensureAppWorker();
  caches.delete = async () => assert.fail("the reload can still be refused, and the connection can drop");
  location.href = "https://omp.test/?session=s1";
  const asked = [];
  globalThis.fetch = async (url, init) => { asked.push([url, init.cache]); return new Response("page"); };
  const next = fakeWorker("installing");
  next.postMessage = (message) => {
    assert.deepEqual(message, { type: "SKIP_WAITING" });
    setImmediate(() => activate(registration, next));
  };
  registration.update = async () => {
    startInstall(registration, next);
    setImmediate(() => finishInstall(registration, next));
  };
  assert.equal(await reloadAppFromServer(), true);
  assert.equal(next.state, "activated");
  assert.deepEqual(asked, [["https://omp.test/?session=s1", "reload"]]);
  assert.equal(reloads, 1);
});

test("a forced reload without the server touches nothing", async () => {
  const registration = install();
  await ensureAppWorker();
  location.href = "https://omp.test/";
  assert.equal(await reloadAppFromServer(), false);
  globalThis.fetch = async () => new Response("bad gateway", { status: 502 });
  assert.equal(await reloadAppFromServer(), false);
  assert.equal(registration.updates, 0);
  assert.equal(reloads, 0);
});

test("a server that answers 503 (restarting) is asked again by the next visible tab", async () => {
  let asked = 0;
  globalThis.fetch = async () => {
    asked += 1;
    return asked === 1 ? new Response("restarting", { status: 503 }) : Response.json({ version: "99.0.0" });
  };
  await checkPageVersion();
  assert.equal(readAppUpdate(), null);
  await checkPageVersion();
  assert.equal(readAppUpdate(), "page");
});

test("without worker support a tab that becomes visible still learns that it is outdated", async (t) => {
  install();
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: false });
  assert.equal(await ensureAppWorker(), null);
  globalThis.fetch = async () => Response.json({ version: "99.0.0" });
  t.after(() => delete document.visibilityState);
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  document.dispatchEvent(new Event("visibilitychange"));
  await flush();
  await flush();
  assert.equal(readAppUpdate(), "page");
});

test("applying an outdated page takes the newest worker along, so the reloaded page has nothing left to offer", async () => {
  const registration = install();
  await ensureAppWorker();
  const next = fakeWorker("installing");
  next.postMessage = () => setImmediate(() => activate(registration, next));
  registration.update = async () => {
    startInstall(registration, next);
    setImmediate(() => finishInstall(registration, next));
  };
  await applyAppUpdate();
  assert.equal(next.state, "activated");
  assert.equal(reloads, 1);
});
