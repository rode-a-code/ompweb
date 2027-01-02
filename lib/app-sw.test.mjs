import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

// Runs public/sw.js's fetch, activate and message handlers against a fake Cache Storage. The outbox and push handlers
// are covered by lib/notification-sw.test.mjs, which loads the worker without any caching globals at all.
const { SHELL_VERSION_TOKEN, stampServiceWorker } = await import("../scripts/shell-version.ts");

const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const ORIGIN = "https://omp.test";
const VERSION = "0a1b2c3d4e5f";
const SHELL_CACHE = `ompweb-shell-${VERSION}`;
const ASSETS_CACHE = `ompweb-assets-${VERSION}`;
const offline = () => {
  throw new TypeError("Failed to fetch");
};

/** What fetch() resolves with for a same-origin answer: a constructed Response is "default", never "basic". */
const answered = (response, type = "basic") => Object.defineProperty(response, "type", { value: type });
const html = (body = "<html>shell</html>") => answered(new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } }));
/** A response shaped by hand where a real one cannot be constructed (redirects, opaque answers). */
const shaped = (init) => ({ status: 200, type: "basic", redirected: false, headers: new Headers(), clone() { return this; }, ...init });

/** Request objects as the handler reads them (a real Request cannot be constructed with mode "navigate"). */
const request = (path, { method = "GET", mode = "cors", origin = ORIGIN } = {}) => ({ url: `${origin}${path}`, method, mode, headers: new Headers({ accept: "text/html" }) });
const navigation = (path, options) => request(path, { mode: "navigate", ...options });

/** Cache Storage: one Map of entries per cache name, keyed as the browser does (the key, or the request's URL). */
function fakeCaches(initial = {}) {
  const stores = new Map(Object.entries(initial).map(([name, entries]) => [name, new Map(Object.entries(entries))]));
  const deleted = [];
  const keyOf = (key) => (typeof key === "string" ? key : key.url);
  return {
    stores,
    deleted,
    keys: async () => [...stores.keys()],
    delete: async (name) => {
      deleted.push(name);
      return stores.delete(name);
    },
    open: async (name) => {
      if (!stores.has(name)) stores.set(name, new Map());
      const entries = stores.get(name);
      return { put: async (key, response) => { entries.set(keyOf(key), response); } };
    },
    // As the browser: with a cacheName only that cache is searched, without one every cache is.
    match: async (key, { cacheName } = {}) => {
      for (const [name, entries] of stores) if ((cacheName === undefined || name === cacheName) && entries.has(keyOf(key))) return entries.get(keyOf(key));
      return undefined;
    },
  };
}

function loadWorker({ script = stampServiceWorker(source, VERSION), caches = fakeCaches(), fetch = offline } = {}) {
  const listeners = {};
  let activations = 0;
  let claims = 0;
  const self = {
    addEventListener: (type, listener) => { listeners[type] = listener; },
    location: new URL(`${ORIGIN}/sw.js`),
    skipWaiting: () => { activations += 1; },
    registration: { showNotification: async () => {} },
    clients: { claim: async () => { claims += 1; }, matchAll: async () => [] },
  };
  vm.runInNewContext(script, { self, URL, caches, fetch, setTimeout, clearTimeout, AbortController });
  // The response the page would get, and (once the worker's waitUntil work finished) what ended up in the caches.
  const respond = async (req) => {
    let handled = false;
    let response;
    const background = [];
    listeners.fetch({ request: req, respondWith: (promise) => { handled = true; response = promise; }, waitUntil: (promise) => background.push(promise) });
    if (!handled) return { handled };
    const answer = await response;
    await Promise.all(background);
    return { handled, response: answer };
  };
  return {
    caches,
    listeners,
    fetch: respond,
    activations: () => activations,
    claims: () => claims,
    activate: async () => {
      let done;
      listeners.activate({ waitUntil: (promise) => { done = promise; } });
      await done;
    },
    install: async () => {
      let done;
      listeners.install({ waitUntil: (promise) => { done = promise; } });
      await done;
    },
    message: (data) => listeners.message({ data, ports: [] }),
  };
}

test("a page load is answered by the server, which also fills the shell cache under one fixed key", async () => {
  const fromServer = html();
  const asked = [];
  const caches = fakeCaches();
  const worker = loadWorker({ caches, fetch: async (...call) => { asked.push(call); return fromServer; } });
  const first = await worker.fetch(navigation("/?session=s1"));
  assert.equal(first.handled, true);
  assert.equal(first.response, fromServer, "the server's answer is what the page gets");
  // Never the browser's HTTP cache, which a restored app would otherwise be answered from; redirects stay the browser's.
  assert.deepEqual(asked.map(([url, init]) => [url, { ...init }]), [[`${ORIGIN}/?session=s1`, { cache: "no-cache", credentials: "include", redirect: "manual", headers: { accept: "text/html" } }]].map(([url, init]) => [url, { ...init, headers: asked[0][1].headers }]));
  assert.equal(asked[0][1].headers.accept, "text/html");
  const shell = caches.stores.get(SHELL_CACHE);
  assert.deepEqual([...shell.keys()], ["/index.html"]);
  assert.equal(await shell.get("/index.html").text(), "<html>shell</html>");

  // The sign-in page is the same shell: it replaces the entry instead of adding one per path.
  await worker.fetch(navigation("/login"));
  assert.deepEqual([...shell.keys()], ["/index.html"]);
  assert.deepEqual([...caches.stores.keys()], [SHELL_CACHE]);
});

test("the server's answer wins while it is reachable, even over a cached shell", async () => {
  const fromServer = html("<html>fresh</html>");
  const worker = loadWorker({ caches: fakeCaches({ [SHELL_CACHE]: { "/index.html": html("<html>old</html>") } }), fetch: async () => fromServer });
  assert.equal((await worker.fetch(navigation("/"))).response, fromServer);
});

test("offline, a page load gets the cached shell", async () => {
  const cached = html("<html>cached shell</html>");
  const worker = loadWorker({ caches: fakeCaches({ [SHELL_CACHE]: { "/index.html": cached } }) });
  assert.equal((await worker.fetch(navigation("/"))).response, cached);
  assert.equal((await worker.fetch(navigation("/login?next=%2F"))).response, cached, "every page is the same shell");
});

test("offline with no cached shell, the page gets the network error", async () => {
  await assert.rejects(loadWorker().fetch(navigation("/")), /Failed to fetch/);
});

for (const [label, response] of [
  ["a 401", answered(new Response("sign in", { status: 401, headers: { "content-type": "text/html" } }))],
  ["a 307", shaped({ status: 307, headers: new Headers({ location: "/login", "content-type": "text/html" }) })],
  ["the redirect of a signed-out visit (redirect: manual)", shaped({ status: 0, type: "opaqueredirect" })],
  ["an answer reached through a redirect", shaped({ redirected: true, headers: new Headers({ "content-type": "text/html" }) })],
  ["JSON", answered(new Response("{}", { headers: { "content-type": "application/json" } }))],
  ["a cross-origin answer", shaped({ type: "cors", headers: new Headers({ "content-type": "text/html" }) })],
  ["a 404 page", answered(new Response("missing", { status: 404, headers: { "content-type": "text/html" } }))],
]) test(`${label} is passed through and never becomes the shell`, async () => {
  const caches = fakeCaches();
  const worker = loadWorker({ caches, fetch: async () => response });
  assert.equal((await worker.fetch(navigation("/"))).response, response);
  assert.deepEqual([...caches.stores.keys()], [], "nothing was opened for writing");
});

test("a failing Cache API never breaks the page load", async () => {
  const fromServer = html();
  const caches = fakeCaches();
  caches.open = async () => {
    throw new DOMException("quota", "QuotaExceededError");
  };
  const worker = loadWorker({ caches, fetch: async () => fromServer });
  assert.equal((await worker.fetch(navigation("/"))).response, fromServer);
});

test("an /assets/ file is fetched once and answered from the cache afterwards", async () => {
  const fromServer = answered(new Response("console.log(1)", { headers: { "content-type": "text/javascript" } }));
  let asked = 0;
  const caches = fakeCaches();
  const worker = loadWorker({ caches, fetch: async () => { asked += 1; return fromServer; } });
  const file = request("/assets/client-abc123.js");
  assert.equal((await worker.fetch(file)).response, fromServer);
  assert.equal(await (await worker.fetch(file)).response.text(), "console.log(1)");
  assert.equal(asked, 1, "the second load never reaches the server");
  assert.deepEqual([...caches.stores.keys()], [ASSETS_CACHE]);
  assert.deepEqual([...caches.stores.get(ASSETS_CACHE).keys()], [`${ORIGIN}/assets/client-abc123.js`]);
});

test("the event-stream worker is kept under its versioned address, so an app opened offline can start it", async () => {
  const caches = fakeCaches();
  let online = true;
  const worker = loadWorker({ caches, fetch: async () => {
    if (!online) throw new TypeError("Failed to fetch");
    return answered(new Response("worker()"));
  } });
  const script = request("/event-stream-worker.js?v=0123456789ab");
  await worker.fetch(script);
  assert.deepEqual([...caches.stores.get(ASSETS_CACHE).keys()], [`${ORIGIN}/event-stream-worker.js?v=0123456789ab`]);
  online = false;
  assert.equal(await (await worker.fetch(script)).response.text(), "worker()");
  await assert.rejects(worker.fetch(request("/event-stream-worker.js?v=ba9876543210")), /Failed to fetch/, "another version's worker is not this one");
  assert.equal((await worker.fetch(request("/event-stream-worker.js?v=dev"))).handled, false);
});

test("a cached /assets/ file is served offline", async () => {
  const cached = answered(new Response("console.log(1)"));
  const worker = loadWorker({ caches: fakeCaches({ [ASSETS_CACHE]: { [`${ORIGIN}/assets/client-abc123.js`]: cached } }) });
  assert.equal((await worker.fetch(request("/assets/client-abc123.js"))).response, cached);
});

for (const [label, response] of [
  ["missing", answered(new Response("not found", { status: 404 }))],
  ["redirected", shaped({ redirected: true })],
  ["partial", answered(new Response("part", { status: 206 }))],
]) test(`a ${label} /assets/ file is passed through and not cached`, async () => {
  const caches = fakeCaches();
  const worker = loadWorker({ caches, fetch: async () => response });
  assert.equal((await worker.fetch(request("/assets/gone.js"))).response, response);
  assert.deepEqual([...caches.stores.keys()], []);
});

test("API requests, streams, other files, other origins and non-GET requests get no respondWith", async () => {
  let asked = 0;
  const worker = loadWorker({ fetch: async () => { asked += 1; return html(); } });
  const leftAlone = [
    request("/api/sessions"),
    request("/api/events"),
    request("/api/agent/s1", { method: "POST" }),
    request("/api/files/preview.html", { mode: "navigate" }),
    request("/api", { mode: "navigate" }),
    navigation("/", { method: "POST" }),
    navigation("/", { origin: "https://elsewhere.example" }),
    request("/event-stream-worker.js"),
    request("/_bun/client.js"),
    request("/icon-192.png"),
    request("/sw.js"),
    request("/assets/client.js", { method: "POST" }),
    request("/assets/client.js", { origin: "https://cdn.example" }),
  ];
  for (const req of leftAlone) {
    const { handled } = await worker.fetch(req);
    assert.equal(handled, false, `${req.method} ${req.url}`);
  }
  assert.equal(asked, 0);
});

test("activate only claims the open pages: no cache is deleted when a version takes over", async () => {
  const caches = fakeCaches({
    [SHELL_CACHE]: {},
    [ASSETS_CACHE]: {},
    "ompweb-shell-000000000000": {},
    "ompweb-assets-000000000000": {},
    "another-app": {},
  });
  const worker = loadWorker({ caches });
  await worker.activate();
  assert.deepEqual(caches.deleted, [], "an update activated offline must still find the shell it replaced");
  assert.equal(worker.claims(), 1);
});

test("a version stores its shell, and only then drops earlier versions' caches and nothing else", async () => {
  const caches = fakeCaches({
    "ompweb-shell-000000000000": { "/index.html": html("<html>old</html>") },
    "ompweb-assets-000000000000": {},
    "ompweb-shell-111111111111": {},
    "another-app": {},
    "ompweb-shell": {},
  });
  const worker = loadWorker({ caches, fetch: async () => html("<html>new</html>") });
  await worker.fetch(navigation("/"));
  assert.deepEqual(caches.deleted.sort(), ["ompweb-assets-000000000000", "ompweb-shell-000000000000", "ompweb-shell-111111111111"]);
  assert.deepEqual([...caches.stores.keys()].sort(), [SHELL_CACHE, "another-app", "ompweb-shell"].sort());
});

test("a version that could not store its shell leaves earlier versions' caches alone", async () => {
  const caches = fakeCaches({ "ompweb-shell-000000000000": { "/index.html": html("<html>old</html>") } });
  const open = caches.open;
  caches.open = async (name) => {
    if (name === SHELL_CACHE) throw new DOMException("quota", "QuotaExceededError");
    return open(name);
  };
  const worker = loadWorker({ caches, fetch: async () => html("<html>new</html>") });
  await worker.fetch(navigation("/"));
  assert.deepEqual(caches.deleted, []);
});

for (const [label, response] of [
  ["a redirect", shaped({ status: 0, type: "opaqueredirect" })],
  ["a 401", answered(new Response("sign in", { status: 401, headers: { "content-type": "text/html" } }))],
]) test(`${label} is no shell, so it drops no earlier version's caches either`, async () => {
  const caches = fakeCaches({ "ompweb-shell-000000000000": { "/index.html": html("<html>old</html>") } });
  const worker = loadWorker({ caches, fetch: async () => response });
  await worker.fetch(navigation("/"));
  assert.deepEqual(caches.deleted, []);
});

test("an update that activated while offline still opens the shell and the assets of the version it replaced", async () => {
  const shell = html("<html>old shell</html>");
  const script = answered(new Response("old()"));
  const caches = fakeCaches({
    "ompweb-shell-000000000000": { "/index.html": shell },
    "ompweb-assets-000000000000": { [`${ORIGIN}/assets/client-old.js`]: script },
  });
  const worker = loadWorker({ caches });
  await worker.activate();
  assert.equal((await worker.fetch(navigation("/"))).response, shell);
  assert.equal((await worker.fetch(request("/assets/client-old.js"))).response, script);
  await assert.rejects(worker.fetch(request("/assets/never-cached.js")), /Failed to fetch/);
});

test("offline, the newest earlier version answers first, and this version's own copy beats both", async () => {
  const older = html("<html>older</html>");
  const newer = html("<html>newer</html>");
  const own = html("<html>own</html>");
  const caches = fakeCaches({ "ompweb-shell-000000000000": { "/index.html": older }, "ompweb-shell-111111111111": { "/index.html": newer } });
  assert.equal((await loadWorker({ caches }).fetch(navigation("/"))).response, newer);
  caches.stores.set(SHELL_CACHE, new Map([["/index.html", own]]));
  assert.equal((await loadWorker({ caches }).fetch(navigation("/"))).response, own);
});

test("online, an earlier version's copy is never used: the server's answer and this version's own cache are", async () => {
  const fromServer = answered(new Response("new()"));
  const caches = fakeCaches({ "ompweb-assets-000000000000": { [`${ORIGIN}/assets/client-abc123.js`]: answered(new Response("old()")) } });
  const worker = loadWorker({ caches, fetch: async () => fromServer });
  assert.equal((await worker.fetch(request("/assets/client-abc123.js"))).response, fromServer);
});

test("a waiting version activates only on the SKIP_WAITING message", () => {
  const worker = loadWorker();
  worker.message({ type: "omp-outbox-capability" });
  worker.message({ type: "something-else" });
  assert.equal(worker.activations(), 0);
  worker.message({ type: "SKIP_WAITING" });
  assert.equal(worker.activations(), 1);
});

test("the first caching version takes over at install: a fresh profile and the push-only worker's profile have nothing cached", async () => {
  for (const existing of [{}, { "another-app": {}, "ompweb-shell": {}, [ASSETS_CACHE]: {} }]) {
    const worker = loadWorker({ caches: fakeCaches(existing) });
    await worker.install();
    assert.equal(worker.activations(), 1, Object.keys(existing).join(", ") || "no caches");
  }
});

test("a version that finds an earlier version's shell cache installs and waits for the update toast", async () => {
  const worker = loadWorker({ caches: fakeCaches({ "ompweb-shell-000000000000": {} }) });
  await worker.install();
  assert.equal(worker.activations(), 0);
  assert.equal(worker.claims(), 0);
});

test("a profile whose Cache API fails has nothing to lose either: the version takes over at install", async () => {
  const caches = fakeCaches();
  caches.keys = async () => {
    throw new DOMException("denied", "SecurityError");
  };
  const worker = loadWorker({ caches });
  await worker.install();
  assert.equal(worker.activations(), 1);
});

test("the outbox capability probe is still answered next to SKIP_WAITING", () => {
  const worker = loadWorker();
  const replies = [];
  worker.listeners.message({ data: { type: "omp-outbox-capability" }, ports: [{ postMessage: (reply) => replies.push(reply) }] });
  assert.deepEqual(replies.map((reply) => ({ ...reply })), [{ type: "omp-outbox-capability", version: 2 }]);
});

for (const version of [SHELL_VERSION_TOKEN, "dev", VERSION.slice(0, 11), `${VERSION}0`, VERSION.toUpperCase()]) {
  test(`a worker not stamped with a 12-hex version (${version}) intercepts nothing`, async () => {
    let asked = 0;
    const worker = loadWorker({ script: stampServiceWorker(source, version), fetch: async () => { asked += 1; return html(); } });
    assert.equal((await worker.fetch(navigation("/"))).handled, false);
    assert.equal((await worker.fetch(request("/assets/client.js"))).handled, false);
    assert.equal(asked, 0);
    assert.deepEqual([...worker.caches.stores.keys()], []);
  });
}
