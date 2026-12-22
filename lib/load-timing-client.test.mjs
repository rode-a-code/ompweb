import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const { markLoad, resetLoadTimingsForTests, routeForUrl, startSessionLoad } = await import("./load-timing-client.ts");
const { LOAD_KINDS, LOAD_MARKS, LOAD_ROUTES, LOAD_SPANS } = await import("./load-timing.ts");

const STRING_ENUMS = new Set([...LOAD_KINDS, ...LOAD_ROUTES, ...LOAD_SPANS, ...LOAD_MARKS]);

function assertOnlyEnumStrings(value, path = "record") {
  if (typeof value === "string") {
    assert.ok(STRING_ENUMS.has(value), `free string at ${path}: ${JSON.stringify(value)}`);
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => assertOnlyEnumStrings(item, `${path}[${index}]`));
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) assertOnlyEnumStrings(item, `${path}.${key}`);
  }
}

function resourceEntry(name, overrides = {}) {
  return {
    name,
    startTime: 0,
    duration: 100,
    domainLookupStart: 0,
    domainLookupEnd: 0,
    connectStart: 0,
    connectEnd: 0,
    requestStart: 10,
    responseStart: 40,
    responseEnd: 60,
    transferSize: 120,
    encodedBodySize: 100,
    decodedBodySize: 300,
    serverTiming: [],
    ...overrides,
  };
}

const navigationEntry = {
  redirectStart: 0,
  redirectEnd: 0,
  domainLookupStart: 1,
  domainLookupEnd: 2,
  connectStart: 2,
  connectEnd: 4,
  secureConnectionStart: 0,
  requestStart: 4,
  responseStart: 11,
  responseEnd: 16,
  domInteractive: 20,
  domContentLoadedEventEnd: 25,
  loadEventEnd: 30,
};

/** Fresh module state, a fake clock, fake resource/navigation entries, a fake observer and a POST recorder. */
function setupClient(t) {
  resetLoadTimingsForTests();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  const resources = [];
  const navigations = [];
  const posts = [];
  const originalNow = Object.getOwnPropertyDescriptor(performance, "now");
  const originalEntries = Object.getOwnPropertyDescriptor(performance, "getEntriesByType");
  const originalObserver = globalThis.PerformanceObserver;
  const originalFetch = globalThis.fetch;

  Object.defineProperty(performance, "now", { configurable: true, value: () => clock });
  Object.defineProperty(performance, "getEntriesByType", {
    configurable: true,
    value: (type) => (type === "resource" ? resources : type === "navigation" ? navigations : []),
  });
  const observers = [];
  globalThis.PerformanceObserver = class FakePerformanceObserver {
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }
    observe(options) {
      this.options = options;
    }
    disconnect() {
      this.disconnected = true;
    }
    emit(entries) {
      this.callback({ getEntries: () => entries });
    }
  };
  globalThis.fetch = async (url, init) => {
    if (String(url) === "/api/load-timings" && init?.method === "POST") {
      posts.push(JSON.parse(init.body));
      return Response.json({ written: 1 });
    }
    return Response.json({});
  };

  t.after(() => {
    resetLoadTimingsForTests();
    t.mock.timers.reset();
    if (originalNow) Object.defineProperty(performance, "now", originalNow);
    else delete performance.now;
    if (originalEntries) Object.defineProperty(performance, "getEntriesByType", originalEntries);
    else delete performance.getEntriesByType;
    if (originalObserver === undefined) delete globalThis.PerformanceObserver;
    else globalThis.PerformanceObserver = originalObserver;
    globalThis.fetch = originalFetch;
  });

  return {
    resources,
    navigations,
    posts,
    observer: () => observers.at(-1),
    setClock(value) {
      clock = value;
    },
    /** A finished record is posted a second later. */
    flush() {
      t.mock.timers.tick(1_000);
    },
  };
}

test("routeForUrl maps known API URLs to route enums and drops everything else", () => {
  assert.equal(routeForUrl("https://omp.test/api/sessions"), "sessions");
  assert.equal(routeForUrl("https://omp.test/api/sessions?id=x"), "sessions");
  assert.equal(routeForUrl("https://omp.test/api/projects"), "projects");
  assert.equal(routeForUrl("https://omp.test/api/sessions/0a000000-0000-4000-8000-0000000000aa"), "session");
  assert.equal(routeForUrl("https://omp.test/api/sessions/0a000000-0000-4000-8000-0000000000aa/context?leafId=e1"), "session-context");
  assert.equal(routeForUrl("https://omp.test/api/sessions/0a000000-0000-4000-8000-0000000000aa/state"), "session-state");
  assert.equal(routeForUrl("https://omp.test/api/sessions/0a000000-0000-4000-8000-0000000000aa/subagents"), null);
  assert.equal(routeForUrl("https://omp.test/api/load-timings?limit=10"), null);
  assert.equal(routeForUrl("https://omp.test/api/agent/0a000000-0000-4000-8000-0000000000aa"), null);
  assert.equal(routeForUrl("not a url"), null);
});

test("an app load posts one complete record with navigation phases, route timings, server spans and marks", async (t) => {
  const client = setupClient(t);
  client.navigations.push(navigationEntry);
  client.resources.push(
    resourceEntry("https://omp.test/api/sessions", {
      startTime: 5,
      serverTiming: [
        { name: "host-list", duration: 12.34 },
        { name: "secret-span", duration: 1 },
        { name: "serialise", duration: 0.5, description: "secret description" },
      ],
    }),
    resourceEntry("https://omp.test/api/projects", {
      startTime: 6,
      serverTiming: [{ name: "host-list", duration: 8 }],
    }),
  );
  client.setClock(100);
  markLoad("list-cached");
  client.setClock(150);
  markLoad("projects-cached");
  client.setClock(180);
  markLoad("projects-live");
  client.setClock(400);
  markLoad("list-live");
  client.flush();

  assert.equal(client.posts.length, 1);
  const record = client.posts[0];
  assert.equal(record.kind, "app");
  assert.equal(record.complete, true);
  assert.equal(record.durationMs, 400);
  assert.deepEqual(record.marks, [
    { mark: "list-cached", atMs: 100 },
    { mark: "projects-cached", atMs: 150 },
    { mark: "projects-live", atMs: 180 },
    { mark: "list-live", atMs: 400 },
  ]);
  assert.deepEqual(record.phases, {
    dnsMs: 1,
    connectMs: 2,
    requestMs: 7,
    responseMs: 5,
    domInteractiveMs: 20,
    domContentLoadedMs: 25,
    loadMs: 30,
  });
  assert.deepEqual(record.routes.map((route) => route.route), ["sessions", "projects"]);
  const sessions = record.routes[0];
  assert.equal(sessions.startMs, 5);
  assert.equal(sessions.durationMs, 100);
  assert.equal(sessions.waitMs, 30);
  assert.equal(sessions.downloadMs, 20);
  assert.equal(sessions.transferBytes, 120);
  assert.equal(sessions.encodedBytes, 100);
  assert.equal(sessions.decodedBytes, 300);
  assert.deepEqual(sessions.server, [
    { span: "host-list", ms: 12.34 },
    { span: "serialise", ms: 0.5 },
  ]);
  assertOnlyEnumStrings(record);
  const text = JSON.stringify(record);
  for (const forbidden of ["secret", "omp.test", "/api/", "0a000000"]) assert.equal(text.includes(forbidden), false);
});

const SESSION_URL = "https://omp.test/api/sessions/0a000000-0000-4000-8000-0000000000aa";

test("a session open records every request from its start, also one the browser reports late", async (t) => {
  const client = setupClient(t);
  client.setClock(100);
  startSessionLoad();
  client.setClock(150);
  markLoad("transcript-cached");
  client.setClock(300);
  markLoad("transcript-live");
  client.setClock(450);
  markLoad("transcript-painted");
  client.resources.push(
    resourceEntry(`${SESSION_URL}/state`, { startTime: 40 }),
    resourceEntry(`${SESSION_URL}?deferThinking=1`, {
      startTime: 101,
      serverTiming: [{ name: "host-lookup", duration: 2 }, { name: "host-read", duration: 30 }],
    }),
    resourceEntry("https://omp.test/api/sessions", { startTime: 120 }),
    resourceEntry(`${SESSION_URL}/context`, { startTime: 451 }),
  );
  client.flush();

  assert.equal(client.posts.length, 1);
  const [record] = client.posts;
  assert.equal(record.kind, "session");
  assert.equal(record.complete, true);
  assert.equal(record.durationMs, 350);
  assert.deepEqual(record.marks, [{ mark: "transcript-cached", atMs: 50 }, { mark: "transcript-live", atMs: 200 }, { mark: "transcript-painted", atMs: 350 }]);
  assert.deepEqual(record.routes.map((route) => [route.route, route.startMs]), [["session", 1]]);
  assert.deepEqual(record.routes[0].server, [{ span: "host-lookup", ms: 2 }, { span: "host-read", ms: 30 }]);
  assert.deepEqual(record.phases, {});
  assertOnlyEnumStrings(record);
});

test("opening another session ends the first as incomplete and splits the requests between them", async (t) => {
  const client = setupClient(t);
  client.setClock(100);
  startSessionLoad();
  client.setClock(200);
  startSessionLoad();
  client.setClock(260);
  markLoad("transcript-painted");
  client.resources.push(
    resourceEntry(SESSION_URL, { startTime: 110 }),
    resourceEntry(`${SESSION_URL}/state`, { startTime: 210 }),
  );
  client.flush();
  assert.deepEqual(client.posts.map((record) => [record.complete, record.durationMs, record.routes.map((route) => route.route)]), [
    [false, 100, ["session"]],
    [true, 60, ["session-state"]],
  ]);
});

test("an app load ends once both the sessions and the workspaces are live, whatever a session open does", async (t) => {
  const client = setupClient(t);
  client.setClock(10);
  startSessionLoad();
  client.setClock(20);
  markLoad("list-live");
  client.setClock(30);
  markLoad("transcript-painted");
  client.flush();
  assert.deepEqual(client.posts.map((record) => record.kind), ["session"]);
  client.setClock(90);
  markLoad("projects-live");
  client.flush();
  assert.deepEqual(client.posts.map((record) => [record.kind, record.complete, record.durationMs]), [["session", true, 20], ["app", true, 90]]);
});

test("records still in flight after 60 s are posted as incomplete", async (t) => {
  const client = setupClient(t);
  client.setClock(10);
  startSessionLoad();
  markLoad("transcript-cached");
  t.mock.timers.tick(59_000);
  assert.equal(client.posts.length, 0);
  t.mock.timers.tick(1_000);
  client.flush();
  assert.deepEqual(client.posts.map((record) => [record.kind, record.complete]).sort(), [["app", false], ["session", false]]);
});

test("the resource observer observes buffered resources and feeds route timings", async (t) => {
  const client = setupClient(t);
  markLoad("list-cached");
  const observer = client.observer();
  assert.ok(observer, "observer installed");
  assert.deepEqual(observer.options, { type: "resource", buffered: true });
  observer.emit([resourceEntry("https://omp.test/api/projects", {
    startTime: 50,
    serverTiming: [{ name: "host-list", duration: 4 }],
  })]);
  client.setClock(80);
  markLoad("list-live");
  markLoad("projects-live");
  client.flush();
  const record = client.posts[0];
  assert.equal(record.routes.length, 1);
  assert.equal(record.routes[0].route, "projects");
  assert.deepEqual(record.routes[0].server, [{ span: "host-list", ms: 4 }]);
  assertOnlyEnumStrings(record);
});
