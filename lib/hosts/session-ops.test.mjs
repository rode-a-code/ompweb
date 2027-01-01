import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { sessionOps } = await import("./session-ops.ts");
const { invalidateSessionListCache } = await import("../session-reader.ts");

const SESSION_ID = "11111111-2222-4333-8444-555555555555";

/** Throwaway agent dir holding one fixture session (as in session-reader.test.mjs). */
function withAgentDir(run) {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-session-ops-"));
  const projectDir = join(agentDir, "sessions", "-project");
  mkdirSync(projectDir, { recursive: true });
  const lines = [
    { type: "session", version: 3, id: SESSION_ID, cwd: tmpdir(), timestamp: "2026-01-01T00:00:00.000Z" },
    { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hello" } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", provider: "test", model: "m", content: [{ type: "text", text: "hi" }] } },
  ];
  writeFileSync(join(projectDir, "2026-01-01_fixture.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  invalidateSessionListCache();
  return Promise.resolve(run()).finally(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    invalidateSessionListCache();
    rmSync(agentDir, { recursive: true, force: true });
  });
}

const options = { deferThinking: false, deferMedia: false };

test("readSession returns the session's info and context", () => withAgentDir(async () => {
  const result = await sessionOps.readSession(SESSION_ID, options);
  assert.equal(result.ok, true);
  assert.equal(result.value.info.id, SESSION_ID);
  assert.ok(result.value.context.messages.length > 0);
}));

test("readContext with prompts returns the branch's own prompts, not the transcript", () => withAgentDir(async () => {
  const result = await sessionOps.readContext(SESSION_ID, undefined, {
    ...options, includePreCompaction: false, boundary: false, sync: null, prompts: true,
  });
  assert.deepEqual(result, {
    ok: true,
    value: {
      prompts: [{
        entryId: "u1",
        timestamp: Date.parse("2026-01-01T00:00:01.000Z"),
        preview: "hello",
        hasImages: false,
      }],
    },
  });
}));

test("searchSessions returns active-context scores and validates the query", () => withAgentDir(async () => {
  const found = await sessionOps.searchSessions("hello");
  assert.equal(found.ok, true);
  assert.equal(typeof found.value[SESSION_ID], "number");

  const missing = await sessionOps.searchSessions("absent");
  assert.deepEqual(missing, { ok: true, value: {} });

  const invalid = await sessionOps.searchSessions("x".repeat(501));
  assert.equal(invalid.ok, false);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.code, "query_too_long");
}));

test("readSession of an unknown id is a 404", () => withAgentDir(async () => {
  const result = await sessionOps.readSession("missing", options);
  assert.equal(result.ok, false);
  assert.equal(result.status, 404);
  assert.equal(result.code, "session_not_found");
}));

test("readMedia rejects a hash that is not 64 lowercase hex chars", () => withAgentDir(async () => {
  const result = await sessionOps.readMedia("x");
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
}));

test("readMedia returns stored bytes and 404s a missing blob", () => withAgentDir(async () => {
  const hash = "a".repeat(64);
  assert.equal((await sessionOps.readMedia(hash)).status, 404);
  mkdirSync(join(process.env.PI_CODING_AGENT_DIR, "blobs"), { recursive: true });
  writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "blobs", hash), "bytes");
  const result = await sessionOps.readMedia(hash);
  assert.equal(result.ok, true);
  assert.ok(result.value instanceof Uint8Array);
  assert.equal(Buffer.from(result.value).toString(), "bytes");
}));

test("renameSessionFile renames the session in listSessions", () => withAgentDir(async () => {
  assert.deepEqual(await sessionOps.renameSessionFile(SESSION_ID, "Renamed"), { ok: true, value: null });
  const session = (await sessionOps.listSessions()).find((s) => s.id === SESSION_ID);
  assert.equal(session?.name, "Renamed");
  assert.equal((await sessionOps.renameSessionFile("missing", "x")).status, 404);
}));

test("preparePoolProject rejects malformed authenticated inputs without a launchable cwd", async () => {
  const root = mkdtempSync(join(tmpdir(), "omp-pool-op-input-"));
  const valid = {
    projectId: "registered-project", creationId: "creation-1",
    origin: "https://fixture.invalid/repo.git", cloneRoot: join(root, "checkout"),
  };
  try {
    for (const input of [
      undefined, null, [], "project", {},
      ...["projectId", "creationId", "origin", "cloneRoot"].flatMap((key) =>
        [undefined, null, 1, {}, []].map((value) => ({ ...valid, [key]: value }))),
      { ...valid, projectId: "../outside" },
      { ...valid, creationId: "two words" },
      { ...valid, creationId: "x".repeat(129) },
      { ...valid, origin: "file:///outside.git" },
      { ...valid, origin: "https://user:secret@fixture.invalid/repo.git" },
      { ...valid, cloneRoot: "relative/checkout" },
      { ...valid, cloneRoot: `${root}/child/../checkout` },
      ...[null, 1, [], {}].map((ref) => ({ ...valid, ref })),
    ]) {
      const result = await sessionOps.preparePoolProject(input);
      assert.equal(result.ok, false, JSON.stringify(input));
      assert.equal(result.status, 400, JSON.stringify(result));
      assert.equal(typeof result.code, "string");
      assert.equal(typeof result.error, "string");
      assert.equal(result.value, undefined, "invalid input cannot supply a launchable cwd");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("searchSessions accepts the exact query limit and empty queries", () => withAgentDir(async () => {
  for (const query of ["", "   ", '""', "z".repeat(500)]) {
    assert.deepEqual(await sessionOps.searchSessions(query), { ok: true, value: {} });
  }
  for (const query of [null, undefined, 42, {}, []]) {
    const result = await sessionOps.searchSessions(query);
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.equal(result.code, "query_too_long");
  }
}));

test("readToolBody returns the full deferred tool input and result, and 404s unknown ids", () => withAgentDir(async () => {
  const TOOL_SESSION_ID = "22222222-3333-4444-8555-666666666666";
  const dir = join(process.env.PI_CODING_AGENT_DIR, "sessions", "-project");
  const long = "R".repeat(10_000);
  const longArg = "S".repeat(3_000);
  const lines = [
    { type: "session", version: 3, id: TOOL_SESSION_ID, cwd: tmpdir(), timestamp: "2026-01-01T00:00:00.000Z" },
    { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hello" } },
    {
      type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        role: "assistant", provider: "test", model: "m",
        content: [
          { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo", script: longArg } },
          { type: "toolCall", id: "call-2", name: "read", arguments: { path: "/tmp/other.txt" } },
          { type: "toolCall", id: "call-3", name: "write", arguments: { path: "/tmp/big.txt" } },
        ],
      },
    },
    {
      type: "message", id: "r1", parentId: "a1", timestamp: "2026-01-01T00:00:03.000Z",
      message: { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: long }], details: { diff: long, patch: long, huge: "X".repeat(20_000) } },
    },
    {
      type: "message", id: "r2", parentId: "r1", timestamp: "2026-01-01T00:00:04.000Z",
      message: { role: "toolResult", toolCallId: "call-2", toolName: "read", content: [{ type: "text", text: "SECOND BODY" }], details: { diff: "D".repeat(9000), patch: "P".repeat(9000), huge: "X".repeat(5000) } },
    },
    {
      type: "message", id: "r3", parentId: "r2", timestamp: "2026-01-01T00:00:05.000Z",
      message: { role: "toolResult", toolCallId: "call-3", toolName: "write", content: [{ type: "text", text: "too big" }], details: { patch: "Q".repeat(16 * 1024 * 1024 + 1) } },
    },
    {
      type: "message", id: "r1dup", parentId: "r3", timestamp: "2026-01-01T00:00:06.000Z",
      message: { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "LAST BODY" }] },
    },
  ];
  writeFileSync(join(dir, "2026-01-02_tools.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  invalidateSessionListCache();

  const input = await sessionOps.readToolBody(TOOL_SESSION_ID, "a1", "call-1");
  assert.equal(input.ok, true);
  assert.equal(input.value.input.script, longArg);
  assert.equal(input.value.result, undefined, "input reads do not carry the result");

  const inputOnly = await sessionOps.readToolBody(TOOL_SESSION_ID, "a1", "call-2");
  assert.deepEqual(inputOnly, { ok: true, value: { input: { path: "/tmp/other.txt" } } });

  const duplicateLast = await sessionOps.readToolBody(TOOL_SESSION_ID, undefined, "call-1");
  assert.equal(duplicateLast.ok, true);
  assert.equal(duplicateLast.value.input, undefined);
  assert.equal(duplicateLast.value.result.content[0].text, "LAST BODY", "the last toolResult with an id wins, as in the UI");

  const resultOnly = await sessionOps.readToolBody(TOOL_SESSION_ID, undefined, "call-2");
  assert.equal(resultOnly.ok, true);
  assert.equal(resultOnly.value.result.content[0].text, "SECOND BODY");
  assert.equal(resultOnly.value.result.details.diff.length, 9000);
  assert.equal(resultOnly.value.result.details.patch.length, 9000);
  assert.equal(Object.hasOwn(resultOnly.value.result.details, "huge"), false, "non-UI details are not returned");

  const tooBig = await sessionOps.readToolBody(TOOL_SESSION_ID, undefined, "call-3");
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.code, "tool_result_too_large");

  const unknown = await sessionOps.readToolBody(TOOL_SESSION_ID, "a1", "missing");
  assert.equal(unknown.ok, false);
  assert.equal(unknown.status, 404);
  assert.equal(unknown.code, "tool_body_not_found");

  const missingSession = await sessionOps.readToolBody("missing", "a1");
  assert.equal(missingSession.ok, false);
  assert.equal(missingSession.status, 404);
  assert.equal(missingSession.code, "session_not_found");
}));
