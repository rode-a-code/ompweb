import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { linkLocalDaemon } from "./hosts/link-driver.test-helper.mjs";

const sessionRoute = await import("../app/api/sessions/[id]/route.ts");
const contextRoute = await import("../app/api/sessions/[id]/context/route.ts");
const sessionsListRoute = await import("../app/api/sessions/route.ts");
const projectsRoute = await import("../app/api/projects/route.ts");
const { invalidateSessionListCache } = await import("./session-reader.ts");
const { closeHostLink, flushLinkSamples } = await import("./hosts/hub.ts");
const { LOAD_SPANS } = await import("./load-timing.ts");

const root = mkdtempSync(join(tmpdir(), "omp-web-load-timing-routes-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(root, "agent");

const sessionId = "0a000000-0000-4000-8000-0000000000aa";
const projectDir = join(root, "agent", "sessions", "-project");
mkdirSync(projectDir, { recursive: true });
writeFileSync(join(projectDir, "session-1.jsonl"), `${[
  JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: root, timestamp: "2026-01-01T00:00:00.000Z" }),
  JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "hello" } }),
  JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:01.000Z", message: { role: "assistant", content: "world" } }),
].join("\n")}\n`);

invalidateSessionListCache();
globalThis.__ompHostLists = undefined;
await linkLocalDaemon({});

after(async () => {
  closeHostLink("local");
  flushLinkSamples();
  invalidateSessionListCache();
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(root, { recursive: true, force: true });
});

function parseServerTiming(response) {
  const header = response.headers.get("server-timing");
  assert.ok(header, "missing Server-Timing header");
  return header.split(",").map((part) => {
    const match = /^([a-z-]+);dur=(\d+(?:\.\d+)?)$/.exec(part.trim());
    assert.ok(match, `bad Server-Timing entry: ${part}`);
    const span = match[1];
    assert.ok(LOAD_SPANS.includes(span), `unknown span name: ${span}`);
    return { span, ms: Number(match[2]) };
  });
}

function assertSpans(response, expected) {
  const spans = parseServerTiming(response);
  for (const span of spans) {
    assert.equal(typeof span.ms, "number");
    assert.ok(Number.isFinite(span.ms) && span.ms >= 0);
  }
  const names = spans.map((span) => span.span);
  for (const name of expected) assert.ok(names.includes(name), `missing span ${name} in ${names.join(", ")}`);
  return names;
}

test("GET /api/sessions reports host-list, running, pins and serialise spans on 200, 304 and ?id=", async () => {
  const res = await sessionsListRoute.GET(new Request("http://localhost/api/sessions"));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.sessions.length, 1);
  assertSpans(res, ["host-list", "running", "pins", "serialise"]);

  const conditional = await sessionsListRoute.GET(new Request("http://localhost/api/sessions", {
    headers: { "if-none-match": res.headers.get("etag") },
  }));
  assert.equal(conditional.status, 304);
  assertSpans(conditional, ["host-list", "running", "pins", "serialise"]);

  const filtered = await sessionsListRoute.GET(new Request(`http://localhost/api/sessions?id=${sessionId}`));
  assert.equal(filtered.status, 200);
  assertSpans(filtered, ["host-list", "running", "serialise"]);
  assert.equal((await filtered.json()).sessions[0].id, sessionId);
});

test("GET /api/projects reports host-list and serialise spans", async () => {
  const res = await projectsRoute.GET(new Request("http://localhost/api/projects"));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.projects));
  assertSpans(res, ["host-list", "serialise"]);
});

test("GET /api/sessions/[id] reports host-lookup, host-read, agent-state and serialise spans", async () => {
  const res = await sessionRoute.GET(
    new Request(`http://localhost/api/sessions/${sessionId}?includeState=1`),
    { params: Promise.resolve({ id: sessionId }) },
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.sessionId, sessionId);
  assert.equal(body.context.messages.length, 2);
  assertSpans(res, ["host-lookup", "host-read", "agent-state", "serialise"]);

  const meta = await sessionRoute.GET(
    new Request(`http://localhost/api/sessions/${sessionId}?meta=1`),
    { params: Promise.resolve({ id: sessionId }) },
  );
  assert.equal(meta.status, 200);
  assertSpans(meta, ["host-lookup", "host-read", "serialise"]);
  assert.equal((await meta.json()).context, undefined);

  const missing = await sessionRoute.GET(
    new Request("http://localhost/api/sessions/0a000000-0000-4000-8000-0000000000ff"),
    { params: Promise.resolve({ id: "0a000000-0000-4000-8000-0000000000ff" }) },
  );
  assert.equal(missing.status, 404);
  assertSpans(missing, ["host-lookup"]);
});

test("GET /api/sessions/[id]/context reports host-lookup, host-read and serialise spans, including 304", async () => {
  const res = await contextRoute.GET(
    new Request(`http://localhost/api/sessions/${sessionId}/context`),
    { params: Promise.resolve({ id: sessionId }) },
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.context.messages.length, 2);
  assertSpans(res, ["host-lookup", "host-read", "serialise"]);

  const etag = res.headers.get("etag");
  assert.ok(etag);
  const conditional = await contextRoute.GET(
    new Request(`http://localhost/api/sessions/${sessionId}/context`, { headers: { "if-none-match": etag } }),
    { params: Promise.resolve({ id: sessionId }) },
  );
  assert.equal(conditional.status, 304);
  assertSpans(conditional, ["host-lookup", "host-read", "serialise"]);
});
