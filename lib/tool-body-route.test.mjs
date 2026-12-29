import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const toolBodyRoute = await import("../app/api/sessions/[id]/entries/[entryId]/tool-body/route.ts");
const toolResultRoute = await import("../app/api/sessions/[id]/tool-results/[toolCallId]/route.ts");
const sessionRoute = await import("../app/api/sessions/[id]/route.ts");
const contextRoute = await import("../app/api/sessions/[id]/context/route.ts");
const { invalidateSessionListCache } = await import("./session-reader.ts");
const { closeHostLink } = await import("./hosts/hub.ts");
const { linkLocalDaemon } = await import("./hosts/link-driver.test-helper.mjs");

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const LONG = "L".repeat(10_000);
const LONG_ARG = "A".repeat(3_000);
const LONG_TODO = "T".repeat(3_000);

async function withAgentDir(run) {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-tool-body-route-"));
  const projectDir = join(agentDir, "sessions", "-project");
  mkdirSync(projectDir, { recursive: true });
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  invalidateSessionListCache();
  globalThis.__ompHostLists = undefined;
  await linkLocalDaemon({});
  try {
    await run(projectDir);
  } finally {
    closeHostLink("local");
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    invalidateSessionListCache();
    globalThis.__ompHostLists = undefined;
    rmSync(agentDir, { recursive: true, force: true });
  }
}

function writeFixture(projectDir) {
  const at = (n) => `2026-01-01T00:00:${String(n).padStart(2, "0")}.000Z`;
  const lines = [
    { type: "session", version: 3, id: SESSION_ID, cwd: tmpdir(), timestamp: at(0) },
    { type: "message", id: "u1", parentId: null, timestamp: at(1), message: { role: "user", content: "hello" } },
    {
      type: "message", id: "a1", parentId: "u1", timestamp: at(2),
      message: {
        role: "assistant", provider: "test", model: "m",
        content: [
          { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo hi", payload: LONG_ARG } },
          { type: "toolCall", id: "call-2", name: "todo", arguments: { op: "init", list: [{ name: "phase", items: [{ content: LONG_TODO, status: "pending" }] }] } },
        ],
      },
    },
    {
      type: "message", id: "r1", parentId: "a1", timestamp: at(3),
      message: { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: LONG }], details: { diff: LONG, patch: LONG } },
    },
    {
      type: "message", id: "r2", parentId: "r1", timestamp: at(4),
      message: { role: "toolResult", toolCallId: "call-2", toolName: "todo", content: [{ type: "text", text: "todo ok" }], details: { phases: [{ name: "phase", tasks: [{ content: "task", status: "pending" }] }] } },
    },
    {
      type: "message", id: "a2", parentId: "r2", timestamp: at(5),
      message: {
        role: "assistant", provider: "test", model: "m",
        content: [{ type: "toolCall", id: "call-3", name: "show_image", arguments: { path: "/tmp/x.png", caption: "cap" } }],
      },
    },
    {
      type: "message", id: "r3", parentId: "a2", timestamp: at(6),
      message: {
        role: "toolResult", toolCallId: "call-3", toolName: "show_image",
        content: [
          { type: "text", text: `Shown to the user: x.png (10x10)\n${LONG}` },
          { type: "image", url: `/api/media/${"a".repeat(64)}` },
        ],
        details: { images: [{ name: "x.png", width: 10, height: 10 }], caption: "cap" },
      },
    },
  ];
  writeFileSync(join(projectDir, "2026-01-01_fixture.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

const getSession = (query = "") => sessionRoute.GET(
  new Request(`http://localhost/api/sessions/${SESSION_ID}${query}`),
  { params: Promise.resolve({ id: SESSION_ID }) },
);
const getContext = (query = "") => contextRoute.GET(
  new Request(`http://localhost/api/sessions/${SESSION_ID}/context${query}`),
  { params: Promise.resolve({ id: SESSION_ID }) },
);
const getToolBody = (entryId, toolCallId) => toolBodyRoute.GET(
  new Request(`http://localhost/api/sessions/${SESSION_ID}/entries/${entryId}/tool-body${toolCallId === undefined ? "" : `?toolCallId=${encodeURIComponent(toolCallId)}`}`),
  { params: Promise.resolve({ id: SESSION_ID, entryId }) },
);
const getToolResult = (toolCallId) => toolResultRoute.GET(
  new Request(`http://localhost/api/sessions/${SESSION_ID}/tool-results/${encodeURIComponent(toolCallId)}`),
  { params: Promise.resolve({ id: SESSION_ID, toolCallId }) },
);

function contextOf(body) {
  return body.context;
}

test("session route stays full by default and defers big bodies only with deferBodies=1", () => withAgentDir(async (dir) => {
  writeFixture(dir);
  const full = contextOf(await (await getSession("?deferThinking=1")).json());
  const fullAssistant = full.messages.find((message) => message.content?.[0]?.toolCallId === "call-1");
  assert.equal(fullAssistant.content[0].input.payload, LONG_ARG);
  assert.equal(fullAssistant.content[0].deferredInput, undefined);
  const fullResult = full.messages.find((message) => message.toolCallId === "call-1");
  assert.equal(fullResult.content[0].text, LONG);
  assert.equal(fullResult.deferredDetails, undefined);

  const deferred = contextOf(await (await getSession("?deferThinking=1&deferBodies=1")).json());
  const assistant = deferred.messages.find((message) => message.content?.[0]?.toolCallId === "call-1");
  assert.equal(assistant.content[0].input.payload.length, 512);
  assert.equal(assistant.content[0].input.command, "echo hi");
  assert.equal(assistant.content[0].deferredInput, true);
  const todoCall = assistant.content[1];
  assert.equal(todoCall.input.list[0].items[0].content, LONG_TODO, "structured todo input is exempt");
  assert.equal(todoCall.deferredInput, undefined);

  const result = deferred.messages.find((message) => message.toolCallId === "call-1");
  assert.equal(result.content[0].text.length, 512);
  assert.equal(result.content[0].deferred, true);
  assert.equal(result.details.diff.length, 512);
  assert.equal(result.details.patch.length, 512);
  assert.equal(result.deferredDetails, true);

  const todoResult = deferred.messages.find((message) => message.toolCallId === "call-2");
  assert.equal(todoResult.content[0].text, "todo ok");
  assert.equal(todoResult.content[0].deferred, undefined);
  assert.equal(deferred.todoPhases[0].name, "phase", "todo phases metadata stays whole");

  const shown = deferred.messages.find((message) => message.toolCallId === "call-3");
  assert.equal(shown.content[0].text.length, LONG.length + "Shown to the user: x.png (10x10)\n".length);
  assert.equal(shown.content[0].deferred, undefined, "show_image result is exempt");
  assert.equal(shown.content[1].url, `/api/media/${"a".repeat(64)}`);
}));

test("context route and history sync honor deferBodies=1", () => withAgentDir(async (dir) => {
  writeFixture(dir);
  const context = contextOf(await (await getContext("?deferThinking=1&deferBodies=1")).json());
  const result = context.messages.find((message) => message.toolCallId === "call-1");
  assert.equal(result.content[0].text.length, 512);
  assert.equal(result.deferredDetails, true);

  const page = await (await getContext("?sync=1&deferBodies=1")).json();
  const resultFromPage = page.context.messages.find((message) => message.toolCallId === "call-1");
  assert.equal(resultFromPage.content[0].text.length, 512);
  assert.equal(resultFromPage.deferredDetails, true);
}));

test("tool-body route returns the full deferred input and result", () => withAgentDir(async (dir) => {
  writeFixture(dir);
  const response = await getToolBody("a1", "call-1");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.input.payload, LONG_ARG);
  assert.equal(body.result, undefined);

  // No toolCallId selects the sole block of an entry.
  const inputOnly = await (await getToolBody("a2")).json();
  assert.deepEqual(inputOnly, { input: { path: "/tmp/x.png", caption: "cap" } });

  const resultResponse = await getToolResult("call-1");
  assert.equal(resultResponse.status, 200);
  const resultBody = await resultResponse.json();
  assert.equal(resultBody.input, undefined);
  assert.equal(resultBody.result.content[0].text, LONG);
  assert.equal(resultBody.result.details.diff, LONG);
  assert.equal(resultBody.result.details.patch, LONG);
}));

test("tool-body route 404s unknown entries and results", () => withAgentDir(async (dir) => {
  writeFixture(dir);
  const unknownEntry = await getToolBody("missing", "call-1");
  assert.equal(unknownEntry.status, 404);
  assert.equal((await unknownEntry.json()).code, "tool_body_not_found");
  const unknownBlock = await getToolBody("a1", "missing");
  assert.equal(unknownBlock.status, 404);
  assert.equal((await unknownBlock.json()).code, "tool_body_not_found");
  const unknownResult = await getToolResult("missing");
  assert.equal(unknownResult.status, 404);
  assert.equal((await unknownResult.json()).code, "tool_body_not_found");
  const emptyToolCallId = await getToolBody("a1", "");
  assert.equal(emptyToolCallId.status, 400);
  assert.equal((await emptyToolCallId.json()).code, "invalid_tool_call_id");
}));

test("shown=1 returns only show_image calls and results for the gallery", () => withAgentDir(async (dir) => {
  writeFixture(dir);
  const response = await getContext("?deferThinking=1&deferMedia=1&deferBodies=1&shown=1&includePreCompaction=1");
  assert.equal(response.status, 200);
  const { context } = await response.json();
  assert.deepEqual(context.entryIds, ["a2", "r3"]);
  assert.equal(context.messages.length, 2);
  assert.equal(context.messages[0].content[0].toolName, "show_image");
  assert.equal(context.messages[1].content[0].text.length > 10_000, true);

  const bad = await getContext("?shown=1&sync=1");
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, "invalid_shown_options");
}));
