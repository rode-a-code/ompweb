import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, afterEach } from "node:test";

const route = await import("../app/api/load-timings/route.ts");
const { appendLoadTiming, loadTimingsPath, readLoadTimings, sanitizeLoadTimingRecord } = await import("./load-timing-store.ts");
const { LOAD_KINDS, LOAD_MARKS, LOAD_ROUTES, LOAD_SPANS } = await import("./load-timing.ts");

const agentDir = mkdtempSync(join(tmpdir(), "omp-web-load-timings-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;

after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});
afterEach(() => {
  rmSync(loadTimingsPath(), { force: true });
  rmSync(`${loadTimingsPath()}.1`, { force: true });
});

const post = (body) =>
  route.POST(new Request("http://localhost/api/load-timings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
const get = (query = "") => route.GET(new Request(`http://localhost/api/load-timings${query}`));
const lines = () => readFileSync(loadTimingsPath(), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));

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

function appRecord(overrides = {}) {
  return {
    kind: "app",
    complete: true,
    durationMs: 123.4,
    phases: { requestMs: 5, dnsMs: 1.5 },
    routes: [{
      route: "sessions",
      startMs: 1,
      durationMs: 12,
      waitMs: 7,
      downloadMs: 3,
      transferBytes: 500,
      encodedBytes: 400,
      decodedBytes: 900,
      server: [{ span: "host-list", ms: 6 }, { span: "serialise", ms: 1 }],
    }],
    marks: [{ mark: "list-live", atMs: 20 }],
    ...overrides,
  };
}

test("the store lives under the agent dir", () => {
  assert.equal(loadTimingsPath(), join(agentDir, "omp-web", "load-timings.jsonl"));
});

test("the store and its directory are created owner-only", () => {
  appendLoadTiming(appRecord());
  if (process.platform === "win32") return;
  assert.equal(statSync(loadTimingsPath()).mode & 0o077, 0);
  assert.equal(statSync(dirname(loadTimingsPath())).mode & 0o077, 0);
});

test("POST rebuilds the record field by field: unknown fields and free strings are dropped", async () => {
  const before = Date.now();
  const res = await post({
    ...appRecord(),
    version: 99,
    serverAt: 1,
    sessionId: "0a000000-0000-4000-8000-0000000000aa",
    cwd: "/home/user/secret-project",
    hostId: "local",
    ua: "Test/1.0",
    title: "my private session title",
    phases: { requestMs: 5, dnsMs: 1.5, secretPhase: 9, loadMs: "300" },
    routes: [{
      ...appRecord().routes[0],
      path: "/api/sessions/0a000000-0000-4000-8000-0000000000aa",
      url: "https://omp.test/api/sessions",
      server: [
        { span: "host-list", ms: 6, description: "secret description", name: "secret" },
        { span: "not-a-span", ms: 2 },
        { span: "serialise", ms: "1" },
      ],
    }, { route: "/api/projects", durationMs: 3 }, "nope"],
    marks: [{ mark: "list-live", atMs: 20, sessionTitle: "secret" }, { mark: "custom-mark", atMs: 1 }, { mark: "list-cached", atMs: "2" }],
  });
  const after = Date.now();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { written: 1 });
  const raw = readFileSync(loadTimingsPath(), "utf8");
  assert.equal(raw.trimEnd().split("\n").length, 1);
  for (const forbidden of ["secret", "/home/user", "/api/sessions", "0a000000", "sessionId", "hostId", "ua", "title", "url", "custom-mark", "not-a-span"]) {
    assert.equal(raw.includes(forbidden), false, `stored line must not contain ${forbidden}`);
  }
  const [stored] = lines();
  assert.deepEqual(Object.keys(stored).sort(), ["complete", "durationMs", "kind", "marks", "phases", "routes", "serverAt", "version"]);
  assert.equal(stored.version, 1);
  assert.equal(stored.kind, "app");
  assert.equal(stored.complete, true);
  assert.equal(stored.durationMs, 123.4);
  assert.ok(stored.serverAt >= before && stored.serverAt <= after, "serverAt is stamped by the server");
  assert.deepEqual(stored.phases, { requestMs: 5, dnsMs: 1.5 });
  assert.deepEqual(stored.routes, [{
    route: "sessions",
    startMs: 1,
    durationMs: 12,
    waitMs: 7,
    downloadMs: 3,
    transferBytes: 500,
    encodedBytes: 400,
    decodedBytes: 900,
    server: [{ span: "host-list", ms: 6 }],
  }]);
  assert.deepEqual(stored.marks, [{ mark: "list-live", atMs: 20 }]);
  assertOnlyEnumStrings(stored);
});

test("invalid records are refused and a missing kind never writes", async () => {
  for (const body of ["null", "[]", '"x"', "{}", '{"kind":"other"}', '{"kind":1}', "{not json"]) {
    const res = await post(body);
    assert.equal(res.status, 400, body);
    assert.equal((await res.json()).code, "invalid_load_timing");
  }
  assert.equal(existsSync(loadTimingsPath()), false);
  assert.equal(sanitizeLoadTimingRecord({ kind: "session" }, 10).kind, "session");
});

test("POST answers 413 above 32 KiB", async () => {
  const res = await post(appRecord({ padding: "x".repeat(32 * 1024) }));
  assert.equal(res.status, 413);
  assert.equal((await res.json()).code, "request_too_large");
});

test("GET returns the newest records first, honours limit, skips bad lines and rebuilds stored records", async () => {
  const missing = await get();
  assert.equal(missing.status, 200);
  assert.equal(missing.headers.get("cache-control"), "no-store");
  assert.deepEqual(await missing.json(), { records: [] });

  appendLoadTiming(appRecord({ durationMs: 1 }), 1000);
  appendLoadTiming(appRecord({ durationMs: 2 }), 2000);
  appendLoadTiming(appRecord({ durationMs: 3 }), 3000);
  // A hand-edited line with extra fields and strings must still come back clean.
  const path = loadTimingsPath();
  const tampered = {
    version: 1,
    kind: "app",
    serverAt: 4000,
    complete: false,
    durationMs: 4,
    phases: { requestMs: 1, evil: "x" },
    routes: [{ route: "sessions", startMs: 0, durationMs: 1, path: "/secret", server: [{ span: "host-list", ms: 1, description: "secret" }] }],
    marks: [{ mark: "list-cached", atMs: 0, title: "secret" }],
    sessionId: "0a000000-0000-4000-8000-0000000000aa",
  };
  appendFileSync(path, `${JSON.stringify(tampered)}\nnot json\n{"kind":"nope"}\n`);

  const all = await get();
  const { records } = await all.json();
  assert.deepEqual(records.map((record) => record.durationMs), [4, 3, 2, 1]);
  assert.deepEqual(records.map((record) => record.serverAt), [4000, 3000, 2000, 1000]);
  assert.deepEqual(Object.keys(records[0]).sort(), ["complete", "durationMs", "kind", "marks", "phases", "routes", "serverAt", "version"]);
  assert.equal(JSON.stringify(records).includes("secret"), false);
  assertOnlyEnumStrings(records);
  assert.deepEqual(records[0].phases, { requestMs: 1 });
  assert.deepEqual(records[0].routes[0].server, [{ span: "host-list", ms: 1 }]);

  const limited = await get("?limit=2");
  assert.deepEqual((await limited.json()).records.map((record) => record.durationMs), [4, 3]);
  const capped = await get("?limit=9999");
  assert.equal((await capped.json()).records.length, 4);
  assert.equal(readLoadTimings(1).length, 1);
});

test("the store rotates above 2 MiB", () => {
  appendLoadTiming(appRecord({ durationMs: 1 }));
  const size = 2 * 1024 * 1024 + 1;
  truncateSync(loadTimingsPath(), size);
  appendLoadTiming(appRecord({ durationMs: 2 }));
  assert.equal(statSync(`${loadTimingsPath()}.1`).size, size);
  assert.deepEqual(lines().map((line) => line.durationMs), [2]);
});
