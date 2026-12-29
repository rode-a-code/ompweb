import assert from "node:assert/strict";
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, truncateSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import fs from "node:fs";
import { mockBuiltin } from "../tests/mock-builtin.mjs";

let isolatedFresh = 0;
const { sessionPathKey } = await import("./paths.ts");
const { buildSessionTree, forEachFileLineSync, getLeafEntryId, serializeTitleSlot } = await import("./omp/session-files.ts");
const { SessionFileTooLargeError } = await import("./session-reader.ts");
const { subscribeSessionFileChanges } = await import("./session-watcher.ts");
const {
  buildSessionContext,
  buildSessionContextSummary,
  cacheSessionPath,
  getSessionEntries,
  getSessionEntriesForDisplay,
  getTodoPhasesFromEntries,
  getSessionHistoryPage,
  getSessionContextBoundary,
  invalidateSessionCaches,
  getSessionEntriesForDisplayAsync,
  invalidateSessionListCache,
  invalidateSessionListMeta,
  invalidateSessionPathCache,
  listAllSessions,
  readSessionHeader,
  readSessionIndexed,
  resolveParentSessionId,
  resolveSessionIdByPath,
  resolveSessionPath,
} = await import("./session-reader.ts");

function userEntry(id, parentId, content, timestamp = "2026-01-01T00:00:00.000Z") {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "user",
      content,
    },
  };
}

test("thinking metadata follows the selected branch in full and summary reads", () => {
  const entries = [
    userEntry("root", null, "hello"),
    { type: "thinking_level_change", id: "auto", parentId: "root", configured: "auto", thinkingLevel: "low" },
    { type: "thinking_level_change", id: "effective", parentId: "auto", thinkingLevel: "high" },
    { type: "thinking_level_change", id: "legacy", parentId: "root", thinkingLevel: "low" },
    { type: "thinking_level_change", id: "off", parentId: "root", configured: "off", thinkingLevel: "off" },
  ];
  for (const build of [buildSessionContext, buildSessionContextSummary]) {
    for (const [leaf, configured, observed] of [
      ["auto", "auto", "low"], ["effective", "auto", "high"], ["legacy", undefined, "low"],
      ["off", "off", "off"], ["root", undefined, undefined], [null, undefined, undefined],
    ]) {
      const state = build(entries, leaf);
      assert.deepEqual([state.configuredThinkingLevel, state.observedThinkingLevel, state.thinkingLevel], [configured, observed, observed ?? "off"], `${build.name}: ${leaf}`);
    }
  }
});

test("an explicit null selector clears the previous setting; an absent selector preserves it", () => withAgentDir(async (dir) => {
  const entries = [
    userEntry("root", null, "hello"),
    { type: "thinking_level_change", id: "fixed", parentId: "root", configured: "high", thinkingLevel: "high" },
    { type: "thinking_level_change", id: "cleared", parentId: "fixed", configured: null, thinkingLevel: null },
    { type: "thinking_level_change", id: "legacy", parentId: "fixed", thinkingLevel: "low" },
  ];
  const file = writeSessionFile(dir, "thinking-clear.jsonl", { id: "thinking-clear", cwd: dir }, entries);
  for (const [leaf, expected] of [["cleared", [undefined, undefined, "off"]], ["legacy", ["high", "low", "low"]]]) {
    for (const [reader, state] of [
      ["full", buildSessionContext(entries, leaf)],
      ["summary", buildSessionContextSummary(entries, leaf)],
      ["page", getSessionHistoryPage(file, null, 1, leaf).history.context],
    ]) {
      assert.deepEqual([state.configuredThinkingLevel, state.observedThinkingLevel, state.thinkingLevel], expected, `${reader}: ${leaf}`);
    }
  }
}));

test("resume restores pre-fallback thinking on the selected branch, not the temporary fixed effort", () => {
  const level = (id, parentId, configured, thinkingLevel) => ({ type: "thinking_level_change", id, parentId, configured, thinkingLevel });
  const model = (id, parentId, name, resolvedModelIsFallback) => ({
    type: "model_change", id, parentId, role: "fallback", model: name, resolvedModelIsFallback,
  });
  const entries = [
    level("auto", null, "auto", "high"),
    model("hop", "auto", "test/secondary", true),
    level("fixed", "hop", "low", "low"),
    userEntry("on-fallback", "fixed", "continue"),
    model("next-hop", "on-fallback", "test/tertiary", true),
    level("next-fixed", "next-hop", "medium", "medium"),
    level("user-pick", "on-fallback", "high", "high"),
    level("pick-after-hop", "next-fixed", "high", "high"),
    model("hop-3", "pick-after-hop", "test/primary", true),
    level("fixed-3", "hop-3", "min", "min"),
    model("primary", "next-fixed", "test/primary", false),
    level("restored", "primary", "auto", "medium"),
  ];
  for (const build of [buildSessionContext, buildSessionContextSummary]) {
    for (const [leaf, configured, observed] of [
      ["on-fallback", "auto", "high"], ["next-fixed", "auto", "high"],
      ["fixed-3", "high", "high"],
      ["user-pick", "high", "high"], ["restored", "auto", "medium"],
    ]) {
      const state = build(entries, leaf);
      assert.deepEqual([state.configuredThinkingLevel, state.observedThinkingLevel, state.thinkingLevel],
        [configured, observed, observed], `${build.name}: ${leaf}`);
    }
  }
});

function assistantEntry(id, parentId, text, timestamp = "2026-01-01T00:00:00.000Z") {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "assistant",
      provider: "test",
      model: "test-model",
      content: [{ type: "text", text }],
    },
  };
}

test("renders the SDK compaction-aware context with aligned entry IDs", () => {
  const entries = [
    userEntry("u1", null, "old user request"),
    assistantEntry("a1", "u1", "old assistant answer"),
    userEntry("u2", "a1", "kept user request"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "old exchange summary",
      firstKeptEntryId: "u2",
      tokensBefore: 123,
    },
    userEntry("u3", "cmp", "after compaction"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["cmp", "u2", "u3"]);
  assert.deepEqual(
    context.messages.map((message) => [message.role, message.customType, message.content]),
    [
      ["custom", "compaction", "old exchange summary"],
      ["user", undefined, "kept user request"],
      ["user", undefined, "after compaction"],
    ],
  );
});

test("can expose pre-compaction entries for read-only transcript browsing", () => {
  const entries = [
    userEntry("u1", null, "old user request"),
    assistantEntry("a1", "u1", "old assistant answer"),
    userEntry("u2", "a1", "kept user request"),
    {
      type: "compaction", id: "cmp", parentId: "u2", timestamp: "2026-01-01T00:00:03.000Z",
      summary: "old exchange summary", firstKeptEntryId: "u2", tokensBefore: 123,
    },
    userEntry("u3", "cmp", "after compaction"),
  ];

  const context = buildSessionContext(entries, undefined, { includePreCompaction: true });

  assert.deepEqual(context.entryIds, ["u1", "a1", "u2", "cmp", "u3"]);
  assert.deepEqual(
    context.messages.map((message) => message.role === "custom" ? message.customType : message.content),
    ["old user request", [{ type: "text", text: "old assistant answer" }], "kept user request", "compaction", "after compaction"],
  );
});

test("uses only the latest compaction on the active path", () => {
  const entries = [
    userEntry("u1", null, "old request"),
    assistantEntry("a1", "u1", "old answer"),
    userEntry("u2", "a1", "first kept request"),
    {
      type: "compaction",
      id: "cmp1",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "first summary",
      firstKeptEntryId: "u2",
      tokensBefore: 100,
    },
    assistantEntry("a2", "cmp1", "second kept answer"),
    userEntry("u3", "a2", "second kept request"),
    {
      type: "compaction",
      id: "cmp2",
      parentId: "u3",
      timestamp: "2026-01-01T00:00:06.000Z",
      summary: "latest summary",
      firstKeptEntryId: "a2",
      tokensBefore: 200,
    },
    assistantEntry("a3", "cmp2", "latest answer"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["cmp2", "a2", "u3", "a3"]);
  assert.equal(context.messages[0].role, "custom");
  assert.equal(context.messages[0].content, "latest summary");
  assert.equal(context.messages.length, context.entryIds.length);
});

test("uses the selected leaf's path before a later compaction", () => {
  const entries = [
    userEntry("u1", null, "root request"),
    assistantEntry("a1", "u1", "root answer"),
    userEntry("u2", "a1", "main branch"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "main branch summary",
      firstKeptEntryId: "u2",
      tokensBefore: 100,
    },
    userEntry("alt", "a1", "alternate branch"),
  ];

  const context = buildSessionContext(entries, "alt");

  assert.deepEqual(context.entryIds, ["u1", "a1", "alt"]);
  assert.equal(context.messages.some((message) => message.role === "custom"), false);
});

test("returns an empty context for a null leaf", () => {
  const context = buildSessionContext([
    userEntry("u1", null, "not active"),
  ], null);

  assert.deepEqual(context.messages, []);
  assert.deepEqual(context.entryIds, []);
});

test("reads the latest valid persisted todo snapshot from the selected branch", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "message",
      id: "todo-main",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "toolResult",
        toolName: "todo",
        content: [],
        details: { phases: [{ name: "Main", tasks: [{ content: "Keep", status: "in_progress" }] }] },
      },
    },
    {
      type: "custom",
      id: "todo-alt",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:02.000Z",
      customType: "user_todo_edit",
      data: { phases: [{ name: "Alternate", tasks: [{ content: "Use this", status: "pending" }] }] },
    },
  ];

  assert.deepEqual(getTodoPhasesFromEntries(entries, "todo-main"), [
    { name: "Main", tasks: [{ content: "Keep", status: "in_progress" }] },
  ]);
  assert.deepEqual(buildSessionContext(entries, "todo-alt").todoPhases, [
    { name: "Alternate", tasks: [{ content: "Use this", status: "pending" }] },
  ]);
});

test("the goal of a session is its branch's last mode change, through compaction and paging", () => {
  const record = (objective, extra = {}) => ({ id: objective, objective, status: "active", tokensUsed: 120, timeUsedSeconds: 7, createdAt: 1, updatedAt: 1, ...extra });
  const mode = (id, parentId, name, goal) => ({ type: "mode_change", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", mode: name, ...(goal ? { data: { goal } } : {}) });
  const entries = [
    userEntry("u1", null, "hi"),
    mode("g1", "u1", "goal", record("old goal")),
    mode("paused", "g1", "goal_paused", record("paused goal", { status: "paused", tokenBudget: 500 })),
    mode("g2", "g1", "goal", record("ship it")),
    userEntry("u2", "g2", "go on"),
    { type: "compaction", id: "c1", parentId: "u2", timestamp: "2026-01-01T00:02:00.000Z", summary: "s", firstKeptEntryId: "u2", tokensBefore: 1 },
    mode("done", "g2", "goal", record("ship it", { status: "complete" })),
    mode("dropped", "g2", "none"),
    mode("plan", "g2", "plan"),
  ];
  const shipped = { id: "ship it", objective: "ship it", status: "active", tokensUsed: 120, timeUsedSeconds: 7 };
  assert.deepEqual(buildSessionContext(entries, "c1").goal, shipped);
  assert.deepEqual(buildSessionContext(entries, "paused").goal, { ...shipped, id: "paused goal", objective: "paused goal", status: "paused", tokenBudget: 500 });
  for (const leaf of ["u1", "done", "dropped", "plan"]) assert.equal(buildSessionContext(entries, leaf).goal, undefined, leaf);

  const dir = mkdtempSync(join(tmpdir(), "omp-goal-"));
  try {
    const file = join(dir, "s.jsonl");
    writeFileSync(file, [{ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir }, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n");
    assert.deepEqual(getSessionHistoryPage(file, null, 200, "c1").history.context.goal, shipped);
    assert.equal(getSessionHistoryPage(file, null, 200, "dropped").history.context.goal, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reads the latest todo snapshot on one chain, not the oldest", () => {
  const entries = [
    {
      type: "message",
      id: "todo-early",
      parentId: null,
      message: {
        role: "toolResult",
        toolName: "todo",
        details: { phases: [{ name: "Early", tasks: [{ content: "step", status: "pending" }] }] },
      },
    },
    {
      type: "message",
      id: "todo-late",
      parentId: "todo-early",
      message: {
        role: "toolResult",
        toolName: "todo",
        details: { phases: [{ name: "Late", tasks: [{ content: "step", status: "completed" }] }] },
      },
    },
  ];

  assert.deepEqual(getTodoPhasesFromEntries(entries, "todo-late"), [
    { name: "Late", tasks: [{ content: "step", status: "completed" }] },
  ]);
});

test("defers historical thinking without changing live-session content", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          { type: "thinking", thinking: "large reasoning" },
          { type: "text", text: "answer" },
        ],
      },
    },
  ];

  const deferred = buildSessionContext(entries, undefined, { deferThinking: true });
  assert.deepEqual(deferred.messages[1].content[0], {
    type: "thinking",
    thinking: "",
    deferred: true,
  });

  const full = buildSessionContext(entries);
  assert.equal(full.messages[1].content[0].thinking, "large reasoning");
});

test("strips unused per-message fields from assistant messages in the display context (#307)", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          // Real payloads nest the signatures inside content blocks too
          // (thinkingSignature on thinking blocks, textSignature on text
          // blocks — see tests/fixtures/omp-delta-stream.ndjson); the strip
          // must drop those as well, not just the message-level fields.
          { type: "thinking", thinking: "large reasoning", thinkingSignature: "c2lnbmF0dXJlLWJsb2Nr" },
          { type: "text", text: "answer", textSignature: "c2lnbmF0dXJlLXRleHQ" },
        ],
        inputTransformations: [{ type: "thinking_dropped", path: "messages.0.content.0", reason: "prefix_binding_mismatch" }],
        thinkingSignature: "c2lnbmF0dXJl",
        requestControls: { maxTokens: 100 },
        contextSnapshot: { tokens: 123 },
      },
    },
  ];

  // Stripped with and without deferThinking: the UI never reads these fields.
  for (const options of [undefined, { deferThinking: true }]) {
    const context = buildSessionContext(entries, undefined, options);
    const assistant = context.messages[1];
    assert.equal("inputTransformations" in assistant, false);
    assert.equal("thinkingSignature" in assistant, false);
    assert.equal("requestControls" in assistant, false);
    assert.equal("contextSnapshot" in assistant, false);
    assert.equal("thinkingSignature" in assistant.content[0], false);
    assert.equal("textSignature" in assistant.content[1], false);
    assert.equal(assistant.content[1].text, "answer");
    assert.equal(assistant.model, "test-model");
  }
  // Without deferThinking the thinking text survives the strip.
  const full = buildSessionContext(entries);
  assert.equal(full.messages[1].content[0].thinking, "large reasoning");
});

test("does not defer empty historical thinking blocks", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: "answer" },
        ],
      },
    },
  ];

  const context = buildSessionContext(entries, undefined, { deferThinking: true });
  assert.deepEqual(context.messages[1].content[0], { type: "thinking", thinking: "" });
});

test("deferThinking tolerates string-content assistant entries without crashing", () => {
  // normalizeToolCalls passes non-array content through unchanged; the
  // defer-thinking branch must not 500 the context route for legacy entries.
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "assistant", content: "legacy plain-text answer" },
    },
  ];

  const context = buildSessionContext(entries, undefined, { deferThinking: true });
  assert.equal(context.messages[1].role, "assistant");
  assert.equal(context.messages[1].content, "legacy plain-text answer");
});

test("deferred history sends user, custom and tool-result images as media URLs", () => withAgentDir(() => {
  const userImage = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "QUJDRA==" },
  };
  const customImage = { type: "image", data: "QUJDRA==", mimeType: "image/jpeg" };
  const toolImage = {
    type: "image",
    source: { type: "base64", media_type: "image/jpeg", data: "QUJDRA==" },
  };
  const toolUrlImage = {
    type: "image",
    source: { type: "url", url: "https://example.com/result.png" },
  };
  const flatToolImage = { type: "image", data: "QUJDRA==", mimeType: "image/png" };
  const blobHash = "a".repeat(64);
  const blobToolImage = { type: "image", data: `blob:sha256:${blobHash}`, mimeType: "image/webp" };
  mkdirSync(join(process.env.PI_CODING_AGENT_DIR, "blobs"), { recursive: true });
  writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "blobs", blobHash), "webp bytes");
  const missingHash = "b".repeat(64);
  const missingToolImage = { type: "image", data: `blob:sha256:${missingHash}`, mimeType: "image/webp" };
  const entries = [
    userEntry("u1", null, [{ type: "text", text: "inspect this" }, userImage]),
    assistantEntry("a1", "u1", "reading"),
    {
      type: "message",
      id: "tr1",
      parentId: "a1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call1",
        content: [{ type: "text", text: "Read image file" }, toolImage, flatToolImage, blobToolImage, missingToolImage, toolUrlImage],
      },
    },
    {
      type: "custom_message",
      id: "c1",
      parentId: "tr1",
      timestamp: "2026-01-01T00:00:02.000Z",
      customType: "note",
      content: [{ type: "text", text: "custom" }, customImage],
      display: true,
    },
    userEntry("u2", "c1", [{ type: "image", data: `blob:sha256:${blobHash}`, mimeType: "image/png" }]),
  ];
  // omp's blob address: sha256 of the decoded bytes ("ABCD").
  const abcd = createHash("sha256").update("ABCD").digest("hex");
  const mediaUrl = (mimeType, hash) => ({ type: "image", mimeType, url: `/api/media/${hash}` });

  const deferred = buildSessionContext(entries, undefined, { deferToolResultImages: true });
  assert.deepEqual(deferred.messages[0].content[1], mediaUrl("image/png", abcd));
  assert.deepEqual(deferred.messages[2].content, [
    { type: "text", text: "Read image file" },
    mediaUrl("image/jpeg", abcd),
    mediaUrl("image/png", abcd),
    mediaUrl("image/webp", blobHash),
    // Same placeholder as the non-deferred path, instead of a URL that 404s.
    { type: "text", text: `[image unavailable: blob ${missingHash.slice(0, 12)}… not found]` },
    toolUrlImage,
  ]);
  assert.deepEqual(deferred.messages[3].content[1], mediaUrl("image/jpeg", abcd));
  assert.deepEqual(deferred.messages[4].content[0], mediaUrl("image/png", blobHash));
  // Inline bytes omp never externalized are kept for the media route.
  assert.equal(readFileSync(join(process.env.PI_CODING_AGENT_DIR, "omp-web", "media", abcd), "utf8"), "ABCD");

  const full = buildSessionContext(entries);
  assert.deepEqual(full.messages[0].content[1], userImage);
  assert.deepEqual(full.messages[2].content.slice(1, 3), [toolImage, flatToolImage]);
  assert.deepEqual(full.messages[3].content[1], customImage);
  assert.equal(full.messages[4].content[0].data, `blob:sha256:${blobHash}`);
}));

test("deferred history pages send user photos as media URLs and keep inline data when off", () => withAgentDir((dir) => {
  const inline = { type: "image", data: "QUJDRA==", mimeType: "image/png" };
  const filePath = writeSessionFile(dir, "2026-01-01_photos.jsonl", { id: "photos", cwd: dir }, [
    userEntry("u1", null, [{ type: "text", text: "photo" }, inline]),
  ]);
  const abcd = createHash("sha256").update("ABCD").digest("hex");

  const deferred = getSessionHistoryPage(filePath, null, 10, undefined, { deferToolResultImages: true }).history.context.messages[0];
  assert.deepEqual(deferred.content[1], { type: "image", mimeType: "image/png", url: `/api/media/${abcd}` });
  assert.equal(readFileSync(join(process.env.PI_CODING_AGENT_DIR, "omp-web", "media", abcd), "utf8"), "ABCD");

  const inlinePage = getSessionHistoryPage(filePath, null, 10).history.context.messages[0];
  assert.deepEqual(inlinePage.content[1], inline);
}));

test("preserves hidden custom messages so the UI can render them collapsed", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "custom_message",
      id: "c1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      customType: "extension_debug",
      content: "hidden extension payload",
      display: false,
      details: { source: "test" },
    },
    assistantEntry("a1", "c1", "done"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["u1", "c1", "a1"]);
  assert.equal(context.messages[1].role, "custom");
  assert.equal(context.messages[1].customType, "extension_debug");
  assert.equal(context.messages[1].display, false);
  assert.equal(context.messages[1].content, "hidden extension payload");
});

test("preserves valid epoch timestamps on synthetic UI messages", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u1",
      timestamp: "1970-01-01T00:00:00.000Z",
      summary: "epoch summary",
      firstKeptEntryId: "u1",
      tokensBefore: 10,
    },
  ];

  const context = buildSessionContext(entries);

  assert.equal(context.messages[0].role, "custom");
  assert.equal(context.messages[0].customType, "compaction");
  assert.equal(context.messages[0].timestamp, 0);
});

test("reads only a bounded session header, including headers larger than 4 KiB", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-header-"));
  const filePath = join(dir, "session.jsonl");
  const parentSession = `/tmp/${"p".repeat(5_000)}.jsonl`;
  writeFileSync(filePath, `${JSON.stringify({
    type: "session",
    version: 3,
    id: "session",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: dir,
    parentSession,
  })}\n${JSON.stringify(userEntry("u1", null, "message"))}\n`);

  try {
    assert.equal(readSessionHeader(filePath)?.parentSession, parentSession);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("returns null for malformed or unbounded session headers", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-header-invalid-"));
  const malformedPath = join(dir, "malformed.jsonl");
  const oversizedPath = join(dir, "oversized.jsonl");
  writeFileSync(malformedPath, "{not-json}\n");
  writeFileSync(oversizedPath, "x".repeat(64 * 1024));

  try {
    assert.equal(readSessionHeader(malformedPath), null);
    assert.equal(readSessionHeader(oversizedPath), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function toolBodyEntries() {
  const at = (n) => `2026-01-01T00:00:${String(n).padStart(2, "0")}.000Z`;
  return [
    userEntry("u1", null, "hello", at(1)),
    {
      type: "message", id: "a1", parentId: "u1", timestamp: at(2),
      message: {
        role: "assistant", provider: "test", model: "m",
        content: [
          { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo hi", nested: { text: "X".repeat(2049), arr: [{ newText: "Y".repeat(3000) }, "short"] }, keep: 7 } },
          { type: "toolCall", id: "call-2", name: "todo", arguments: { op: "init", list: [{ name: "phase", items: [{ content: "T".repeat(3000), status: "pending" }] }] } },
          { type: "toolCall", id: "call-3", name: "show_image", arguments: { path: `/${"p".repeat(3000)}` } },
          { type: "toolCall", id: "call-4", name: "edit", arguments: { path: "/tmp/a.ts", oldText: "O".repeat(3000), newText: "N".repeat(3000) } },
          { type: "toolCall", id: "call-5", name: "ask", arguments: { questions: [{ header: "Q", question: "q".repeat(3000) }] } },
          { type: "toolCall", id: "call-6", name: "hub", arguments: { op: "send", to: ["a"], message: "m".repeat(3000) } },
          { type: "toolCall", id: "call-7", name: "bash", arguments: { command: "cat big" } },
        ],
      },
    },
    { type: "message", id: "r1", parentId: "a1", timestamp: at(3), message: {
      role: "toolResult", toolCallId: "call-1", toolName: "bash",
      content: [{ type: "text", text: "A".repeat(8193) }, { type: "text", text: "B".repeat(8192) }, { type: "text", text: "short" }],
      details: { diff: "D".repeat(8193), patch: "P".repeat(8192), extra: "stripped" },
    } },
    { type: "message", id: "r2", parentId: "r1", timestamp: at(4), message: {
      role: "toolResult", toolCallId: "call-2", toolName: "todo",
      content: [{ type: "text", text: "U".repeat(9000) }],
      details: { phases: [{ name: "phase", tasks: [{ content: "task", status: "pending" }] }] },
    } },
    { type: "message", id: "r3", parentId: "r2", timestamp: at(5), message: {
      role: "toolResult", toolCallId: "call-3", toolName: "show_image",
      content: [{ type: "text", text: "S".repeat(9000) }],
      details: { images: [{ name: "x.png", width: 10, height: 10 }], caption: "cap" },
    } },
    { type: "message", id: "r4", parentId: "r3", timestamp: at(6), message: {
      role: "toolResult", toolCallId: "call-4", toolName: "edit",
      content: [{ type: "text", text: "edit ok" }],
      details: { patch: "E".repeat(9000) },
    } },
    { type: "message", id: "r5", parentId: "r4", timestamp: at(7), message: {
      role: "toolResult", toolCallId: "call-5", toolName: "ask",
      content: [{ type: "text", text: "ask ok" }],
    } },
    { type: "message", id: "r6", parentId: "r5", timestamp: at(8), message: {
      role: "toolResult", toolCallId: "call-6", toolName: "hub",
      content: [{ type: "text", text: "hub ok" }],
      details: { op: "send", receipts: [{ to: "a", outcome: "sent" }] },
    } },
    { type: "message", id: "r7", parentId: "r6", timestamp: at(9), message: {
      role: "toolResult", toolCallId: "call-7", toolName: "bash",
      content: "C".repeat(9000),
    } },
  ];
}

test("deferToolBodies truncates large tool bodies and arguments with marker flags, leaving short and structured ones whole", () => {
  const entries = toolBodyEntries();
  const legacy = buildSessionContext(entries);
  const explicitOff = buildSessionContext(entries, undefined, { deferToolBodies: false });
  assert.equal(JSON.stringify(explicitOff), JSON.stringify(legacy), "default off is byte-identical");
  assert.equal(legacy.messages.find((m) => m.toolCallId === "call-1").content[0].text.length, 8193);

  const deferred = buildSessionContext(entries, undefined, { deferToolBodies: true });
  const assistant = deferred.messages.find((m) => m.role === "assistant");
  const [bash, todo, shown, edit, ask, hub] = assistant.content;
  assert.equal(bash.input.command, "echo hi");
  assert.equal(bash.input.keep, 7);
  assert.equal(bash.input.nested.text.length, 512);
  assert.equal(bash.input.nested.arr[0].newText.length, 512);
  assert.equal(bash.input.nested.arr[1], "short");
  assert.equal(bash.deferredInput, true);
  assert.equal(todo.input.list[0].items[0].content.length, 3000, "todo input is exempt");
  assert.equal(todo.deferredInput, undefined);
  assert.equal(shown.input.path.length, 3001, "show_image input is exempt");
  assert.equal(shown.deferredInput, undefined);
  assert.equal(edit.input.path, "/tmp/a.ts");
  assert.equal(edit.input.oldText.length, 512);
  assert.equal(edit.input.newText.length, 512);
  assert.equal(edit.deferredInput, true);
  assert.equal(ask.input.questions[0].question.length, 3000, "ask input is exempt");
  assert.equal(ask.deferredInput, undefined);
  assert.equal(hub.input.message.length, 3000, "hub input is exempt");
  assert.equal(hub.deferredInput, undefined);

  const result = deferred.messages.find((m) => m.toolCallId === "call-1");
  assert.equal(result.content[0].text.length, 512);
  assert.equal(result.content[0].deferred, true);
  assert.equal(result.content[1].text.length, 8192, "exactly 8192 is not truncated");
  assert.equal(result.content[1].deferred, undefined);
  assert.equal(result.content[2].text, "short");
  assert.equal(result.details.diff.length, 512);
  assert.equal(result.details.patch.length, 8192, "exactly 8192 is not truncated");
  assert.equal(result.details.extra, undefined, "unknown details keys stay stripped");
  assert.equal(result.deferredDetails, true);

  const todoResult = deferred.messages.find((m) => m.toolCallId === "call-2");
  assert.equal(todoResult.content[0].text.length, 9000, "todo result content is exempt");
  assert.equal(todoResult.content[0].deferred, undefined);
  assert.equal(deferred.todoPhases[0].name, "phase", "todo phases metadata is read from the raw entries");

  const shownResult = deferred.messages.find((m) => m.toolCallId === "call-3");
  assert.equal(shownResult.content[0].text.length, 9000, "show_image result content is exempt");
  assert.equal(shownResult.content[0].deferred, undefined);

  const editResult = deferred.messages.find((m) => m.toolCallId === "call-4");
  assert.equal(editResult.details.patch.length, 512);
  assert.equal(editResult.deferredDetails, true);

  const askResult = deferred.messages.find((m) => m.toolCallId === "call-5");
  assert.equal(askResult.content[0].text, "ask ok");

  const hubResult = deferred.messages.find((m) => m.toolCallId === "call-6");
  assert.equal(hubResult.details.receipts[0].outcome, "sent");

  const stringResult = deferred.messages.find((m) => m.toolCallId === "call-7");
  assert.deepEqual(stringResult.content, [{ type: "text", text: "C".repeat(512), deferred: true }], "a string content is wrapped like a text block");
});

test("deferToolBodies works through history pages and summary reads; shownOnly selects show_image entries", () => withAgentDir(async (dir) => {
  const entries = toolBodyEntries();
  const file = writeSessionFile(dir, "2026-01-03_tool-bodies.jsonl", { id: "tool-bodies", cwd: dir }, entries);

  const page = getSessionHistoryPage(file, null, 200, undefined, { deferToolBodies: true });
  const result = page.history.context.messages.find((m) => m.toolCallId === "call-1");
  assert.equal(result.content[0].text.length, 512);
  assert.equal(result.deferredDetails, true);
  const assistant = page.history.context.messages.find((m) => m.role === "assistant");
  assert.equal(assistant.content[0].input.nested.text.length, 512);
  assert.equal(assistant.content[0].deferredInput, true);

  const fullPage = getSessionHistoryPage(file, null, 200);
  const fullResult = fullPage.history.context.messages.find((m) => m.toolCallId === "call-1");
  assert.equal(fullResult.content[0].text.length, 8193);

  // The summary read accepts the option too (its first user message is unaffected).
  assert.equal(buildSessionContextSummary(entries, undefined, { deferToolBodies: true }).firstMessage, "hello");

  const shown = buildSessionContext(entries, undefined, { deferToolBodies: true, shownOnly: true });
  assert.deepEqual(shown.entryIds, ["a1", "r3"]);
  assert.equal(shown.messages[0].content[2].toolName, "show_image");
  assert.equal(shown.messages[1].toolCallId, "call-3");
}));

/** Build a throwaway agent dir with one project directory of session files. */
function withAgentDir(run) {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-agent-"));
  const projectDir = join(agentDir, "sessions", "-project");
  mkdirSync(projectDir, { recursive: true });
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  invalidateSessionListCache();
  return Promise.resolve(run(projectDir)).finally(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    invalidateSessionListCache();
    rmSync(agentDir, { recursive: true, force: true });
  });
}

function writeSessionFile(dir, name, header, entries = []) {
  const filePath = join(dir, name);
  const lines = [JSON.stringify({ type: "session", version: 3, ...header })];
  for (const entry of entries) lines.push(JSON.stringify(entry));
  writeFileSync(filePath, `${lines.join("\n")}\n`);
  return filePath;
}

// omp writes header.parentSession as a file path (RPC branch) OR as a bare
// session id (TUI /fork, `omp --fork`, /tan). Both must link to the parent.
test("links forked children whose parentSession is a bare session id", async () => {
  await withAgentDir(async (dir) => {
    const cwd = join(tmpdir(), "omp-web-missing-project");
    const parentPath = writeSessionFile(dir, "2026-01-01_parent.jsonl", {
      id: "parent-id",
      cwd,
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "root")]);
    writeSessionFile(dir, "2026-01-02_by-path.jsonl", {
      id: "child-by-path",
      cwd,
      timestamp: "2026-01-02T00:00:00.000Z",
      parentSession: parentPath,
    }, [userEntry("u1", null, "branched")]);
    writeSessionFile(dir, "2026-01-03_by-id.jsonl", {
      id: "child-by-id",
      cwd,
      timestamp: "2026-01-03T00:00:00.000Z",
      parentSession: "parent-id",
    }, [userEntry("u1", null, "forked")]);
    writeSessionFile(dir, "2026-01-04_orphan.jsonl", {
      id: "orphan",
      cwd,
      timestamp: "2026-01-04T00:00:00.000Z",
      parentSession: "gone-id",
    }, [userEntry("u1", null, "orphan")]);

    const byId = new Map((await listAllSessions()).map((s) => [s.id, s]));
    assert.equal(byId.get("child-by-path")?.parentSessionId, "parent-id");
    assert.equal(byId.get("child-by-id")?.parentSessionId, "parent-id");
    assert.equal(byId.get("orphan")?.parentSessionId, undefined);
  });
});

test("a parent named by its id resolves from the caches without a list scan while its file exists", async () => {
  await withAgentDir(async (dir) => {
    const cwd = join(tmpdir(), "omp-web-missing-project");
    const parentPath = writeSessionFile(dir, "2026-01-01_parent.jsonl", { id: "parent-id", cwd, timestamp: "2026-01-01T00:00:00.000Z" }, [userEntry("u1", null, "root")]);
    await listAllSessions();
    // The list is gone, as it is 30 s after the last scan: a lookup that needs it has to scan again.
    invalidateSessionListMeta();
    assert.equal(globalThis.__piSessionListCache, undefined);
    assert.equal(await resolveParentSessionId("parent-id"), "parent-id", "the id form, from the id-to-path cache");
    assert.equal(await resolveParentSessionId(parentPath), "parent-id", "the path form, from the path-to-id cache");
    assert.equal(globalThis.__piSessionListCache, undefined, "no scan ran for either form");
    // Only while the file is there: a deleted session is nobody's parent, cached path or not.
    unlinkSync(parentPath);
    assert.equal(await resolveParentSessionId("parent-id"), undefined);
    assert.equal(globalThis.__piPathToSessionIdCache?.has("parent-id"), false);
  });
});

test("a cold session list slower than half a second is logged once, with durations and counts only", async (t) => {
  await withAgentDir(async (dir) => {
    const cwd = join(tmpdir(), "omp-web-missing-project");
    writeSessionFile(dir, "2026-01-01_a.jsonl", { id: "slow-a", cwd, timestamp: "2026-01-01T00:00:00.000Z" }, [userEntry("u1", null, "a")]);
    writeSessionFile(dir, "2026-01-02_b.jsonl", { id: "slow-b", cwd: join(dir, "other"), timestamp: "2026-01-02T00:00:00.000Z" }, [userEntry("u1", null, "b")]);
    const lines = [];
    const warn = console.warn;
    console.warn = (line) => { if (String(line).includes("cold session list")) lines.push(String(line)); };
    t.after(() => { console.warn = warn; });
    const now = Date.now;
    // A frozen clock: the load takes no time, and is not logged.
    Date.now = () => now();
    try {
      await listAllSessions();
    } finally {
      Date.now = now;
    }
    assert.deepEqual(lines, [], "a fast list is not logged");
    // Each reading of the clock is 300 ms after the one before: the scan and the resolution alone pass 500 ms.
    let readings = 0;
    Date.now = () => now() + 300 * readings++;
    try {
      invalidateSessionListMeta();
      await listAllSessions();
    } finally {
      Date.now = now;
    }
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[omp-web\] cold session list: scan \d+ ms, resolve \d+ ms, 2 sessions, 2 cwds$/);
    assert.equal(lines[0].includes(dir), false, "no path is logged");
  });
});

// "Last updated" workspace sorting needs the last message time, which a later
// non-message write (a rename, an auto-name) must not move.
test("lists each session's last message time from the tail, not the file mtime", async () => {
  await withAgentDir(async (dir) => {
    const cwd = join(tmpdir(), "omp-web-missing-project");
    writeSessionFile(dir, "2026-01-01_a.jsonl", { id: "with-messages", cwd, timestamp: "2026-01-01T00:00:00.000Z" }, [
      { ...userEntry("u1", null, "first"), timestamp: "2026-01-01T00:00:01.000Z" },
      { ...userEntry("u2", "u1", "second"), timestamp: "2026-01-02T00:00:00.000Z" },
      { type: "title_change", id: "t1", parentId: "u2", title: "Renamed", timestamp: "2026-03-01T00:00:00.000Z" },
    ]);
    writeSessionFile(dir, "2026-01-02_b.jsonl", { id: "no-messages", cwd, timestamp: "2026-01-02T00:00:00.000Z" });
    const byId = new Map((await listAllSessions()).map((s) => [s.id, s]));
    assert.equal(byId.get("with-messages")?.lastMessageAt, "2026-01-02T00:00:00.000Z");
    assert.equal(byId.get("no-messages")?.lastMessageAt, undefined);
  });
});

// Rules/skills/memory injections land before the first user message and can
// exceed the 4 KiB list-scan prefix; the sidebar and auto-name need that text.
test("lists the first user message even when injected context precedes it beyond the scan prefix", async () => {
  await withAgentDir(async (dir) => {
    const injected = { type: "custom_message", customType: "rules", content: "r".repeat(20_000), display: false };
    writeSessionFile(dir, "2026-01-01_injected.jsonl", {
      id: "injected",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [injected, userEntry("u1", null, "Integrate and deploy"), assistantEntry("a1", "u1", "ok")]);
    // A torn line mentioning "user" must be skipped, not end the scan.
    const tornPath = writeSessionFile(dir, "2026-01-02_torn.jsonl", {
      id: "torn",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-02T00:00:00.000Z",
    }, [injected]);
    appendFileSync(tornPath, `{"type":"message","message":{"role":"user" torn\n${JSON.stringify(userEntry("u1", null, "after torn"))}\n`);
    writeSessionFile(dir, "2026-01-03_huge.jsonl", {
      id: "huge",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-03T00:00:00.000Z",
    }, [injected, userEntry("u1", null, "x".repeat(300_000))]);
    // No fixed read window: the scan reaches a user entry behind 300 KB of context.
    writeSessionFile(dir, "2026-01-04_deep.jsonl", {
      id: "deep",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-04T00:00:00.000Z",
    }, [...Array(15).fill(injected), userEntry("u1", null, "deep prompt")]);

    const byId = new Map((await listAllSessions()).map((s) => [s.id, s]));
    assert.equal(byId.get("injected")?.firstMessage, "Integrate and deploy");
    assert.equal(byId.get("torn")?.firstMessage, "after torn");
    // The list ships firstMessage for every session, so it stays bounded.
    assert.equal(byId.get("huge")?.firstMessage, "x".repeat(4096));
    assert.equal(byId.get("deep")?.firstMessage, "deep prompt");
  });
});

test("stops resolving a session path once the file is deleted", async () => {
  await withAgentDir(async (dir) => {
    const filePath = writeSessionFile(dir, "2026-01-01_doomed.jsonl", {
      id: "doomed",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "hello")]);

    assert.equal(await resolveSessionPath("doomed"), filePath);
    unlinkSync(filePath);
    // A stale cache hit here would make the agent routes spawn omp with
    // --resume against a missing file, silently creating a new session.
    assert.equal(await resolveSessionPath("doomed"), null);
    assert.equal(globalThis.__piSessionPathCache?.has("doomed"), false);
  });
});

test("loads sessions larger than the line-reader chunk without corrupting text", () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-large-"));
  const filePath = join(dir, "large.jsonl");
  // Multi-byte content and >1 MiB of it, so lines and characters both straddle
  // the reader's chunk boundaries.
  const count = 900;
  const lines = [JSON.stringify({
    type: "session",
    version: 3,
    id: "large",
    cwd: dir,
    timestamp: "2026-01-01T00:00:00.000Z",
  })];
  for (let i = 0; i < count; i++) {
    lines.push(JSON.stringify(userEntry(`u${i}`, i === 0 ? null : `u${i - 1}`, `${"あ".repeat(500)}${i}`)));
  }
  writeFileSync(filePath, `${lines.join("\n")}\n`);

  try {
    const entries = getSessionEntries(filePath);
    assert.equal(entries.length, count);
    assert.equal(entries[450].message.content, `${"あ".repeat(500)}450`);
    assert.equal(entries[count - 1].message.content, `${"あ".repeat(500)}${count - 1}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keeps forward and reverse session path caches in sync", async () => {
  const sessionId = "cache-test-session";
  const filePath = join(tmpdir(), "pi-web-cache-test", "..", "cache-test", "session.jsonl");

  cacheSessionPath(sessionId, filePath);
  try {
    assert.equal(
      await resolveSessionIdByPath(filePath),
      sessionId,
    );
  } finally {
    invalidateSessionPathCache(sessionId);
  }

  assert.equal(globalThis.__piSessionPathCache?.has(sessionId), false);
  assert.equal(globalThis.__piPathToSessionIdCache?.has(sessionPathKey(filePath)), false);
});

// The session-file walk cache keys on the sessions-root mtime, which does not
// change when a file is added inside an existing project subdirectory on some
// filesystems (Windows/NTFS). invalidateSessionListCache() must clear it so a
// brand-new session appears in the sidebar without a full app reload.
test("invalidateSessionListCache clears the session-file walk cache", async () => {
  await withAgentDir(async (dir) => {
    writeSessionFile(dir, "2026-01-01_first.jsonl", {
      id: "first",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "first")]);

    const before = await listAllSessions();
    assert.equal(before.some((s) => s.id === "first"), true);

    // Simulate the walk cache being populated; the root mtime does not change
    // when the new file lands inside the project subdirectory.
    writeSessionFile(dir, "2026-01-02_second.jsonl", {
      id: "second",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-02T00:00:00.000Z",
    }, [userEntry("u1", null, "second")]);

    // Without invalidation the stale walk cache would hide the new session.
    invalidateSessionListCache();
    const after = await listAllSessions();
    assert.equal(after.some((s) => s.id === "second"), true);
  });
});

test("invalidateSessionCaches(path) drops only that file's parse caches", async () => {
  await withAgentDir(async (dir) => {
    const fileA = writeSessionFile(dir, "2026-01-01_a.jsonl", {
      id: "a",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "a")]);
    const fileB = writeSessionFile(dir, "2026-01-01_b.jsonl", {
      id: "b",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "b")]);

    // Prime both per-file parse caches.
    getSessionEntries(fileA);
    getSessionEntries(fileB);

    const cacheKey = (p) => sessionPathKey(p);
    assert.equal(globalThis.__ompSessionEntriesCache?.has(cacheKey(fileA)), true);
    assert.equal(globalThis.__ompSessionEntriesCache?.has(cacheKey(fileB)), true);

    // Only A's entry is dropped; B's parse stays cached.
    invalidateSessionCaches(fileA);
    assert.equal(globalThis.__ompSessionEntriesCache?.has(cacheKey(fileA)), false, "A parse cache must drop");
    assert.equal(globalThis.__ompSessionEntriesCache?.has(cacheKey(fileB)), true, "B parse cache must survive");

    // Same-size + same-mtime replacement of A must be re-parsed after the
    // targeted invalidation: the targeted invalidation is the ONLY signal the
    // (size, mtimeMs) key cannot detect.
    const entries = getSessionEntries(fileA);
    assert.equal(entries.length, 1, "A re-parses to fresh contents after targeted invalidation");
  });
});

test("targeted invalidation catches same-size + same-mtime content changes", async () => {
  await withAgentDir(async (dir) => {
    const filePath = writeSessionFile(dir, "2026-01-01_t.jsonl", {
      id: "t",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "version-one")]);

    // Normalize mtime to a whole-millisecond value FIRST so the restore below
    // is exact on filesystems with finer precision (NTFS 100ns): with a
    // fractional original, JS Date truncation would make mtimeMs differ after
    // utimesSync and the stat key would invalidate "for free", masking the
    // very staleness this test must catch.
    const FIXED_MTIME = new Date("2026-01-02T00:00:00.000Z");
    utimesSync(filePath, FIXED_MTIME, FIXED_MTIME);
    const originalStat = statSync(filePath);
    const originalSize = originalStat.size;
    const originalMtime = originalStat.mtimeMs;
    assert.equal(originalMtime, FIXED_MTIME.getTime(), "mtime normalized to whole ms");

    // Prime the parse cache keyed on (size, originalMtime).
    const cachedFirst = getSessionEntries(filePath);
    assert.equal(cachedFirst[0].message.content, "version-one");

    // Rewrite with DIFFERENT content of EXACTLY the same byte length, then
    // restore the mtime: (size, mtimeMs) now matches the cached entry again,
    // so only an explicit invalidation can see through.
    const rewrittenBody = JSON.stringify({ type: "session", version: 3, id: "t", cwd: join(tmpdir(), "omp-web-missing-project"), timestamp: "2026-01-01T00:00:00.000Z" })
      + "\n"
      + JSON.stringify(userEntry("u1", null, "version-two"))
      + "\n";
    assert.equal(
      Buffer.byteLength(rewrittenBody, "utf8"),
      originalSize,
      "rewrite must preserve byte length so the stat key cannot detect it",
    );
    writeFileSync(filePath, rewrittenBody);
    utimesSync(filePath, FIXED_MTIME, FIXED_MTIME);
    const restoredStat = statSync(filePath);
    assert.equal(restoredStat.size, originalSize, "size restored");
    assert.equal(restoredStat.mtimeMs, originalMtime, "mtime restored to pre-rewrite value");

    // WITHOUT invalidation the memoized parse must serve the STALE snapshot —
    // this proves the stat key alone cannot detect the change. Then the
    // targeted invalidation must force a fresh parse.
    const stale = getSessionEntries(filePath);
    assert.equal(stale[0].message.content, "version-one", "cached snapshot served without invalidation (stale)");

    invalidateSessionCaches(filePath);
    const fresh = getSessionEntries(filePath);
    assert.equal(fresh[0].message.content, "version-two", "same-size+mtime change must be picked up after targeted invalidation");
  });
});


test("task toolResults keep size-bounded details; other toolResults stay stripped", () => {
  const entries = [
    {
      type: "message",
      id: "t1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "task",
        content: [],
        details: {
          projectAgentsDir: "C:\work\agents",
          totalDurationMs: 360000,
          progress: [{ id: "Scout", agent: "scout", status: "running", task: "Map", tokens: 100, cost: 0.001 }],
          results: [{
            id: "Scout", agent: "scout", task: "Map", exitCode: 0, tokens: 999000, cost: 1.25,
            output: "x".repeat(5000),
            stderr: "err",
            aborted: false,
            resolvedModel: "m".repeat(5000),
            outputPath: "p".repeat(5000),
          }],
          async: { state: "completed", jobId: "Scout", type: "task", message: "x".repeat(10000) },
          agent: "a".repeat(5000),
        },
      },
    },
    {
      type: "message",
      id: "t2",
      parentId: "t1",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc2",
        toolName: "edit",
        content: [],
        details: { huge: "x".repeat(10000), patch: "the patch" },
      },
    },
  ];
  const context = buildSessionContext(entries);
  const taskMessage = context.messages.find((m) => m.role === "toolResult" && m.toolCallId === "tc1");
  const editMessage = context.messages.find((m) => m.role === "toolResult" && m.toolCallId === "tc2");
  assert.ok(taskMessage);
  const taskDetails = taskMessage.details ?? {};
  assert.ok(Array.isArray(taskDetails.results));
  assert.equal(taskDetails.results[0].tokens, 999000);
  // bulky output is not shipped to the client
  assert.equal("output" in taskDetails.results[0], false);
  assert.equal("stderr" in taskDetails.results[0], false);
  assert.equal(taskDetails.progress[0].id, "Scout");
  assert.equal(taskDetails.async.jobId, "Scout");
  // async is projected: extra payload fields never ride the response
  assert.equal("message" in taskDetails.async, false);
  // long scalar strings are truncated to the 240-char bound
  assert.equal(taskDetails.results[0].resolvedModel.length <= 241, true);
  assert.equal(taskDetails.results[0].outputPath.length <= 241, true);
  // agent is an allowlisted (truncated) field — present but bounded
  assert.equal(taskDetails.results[0].agent.length <= 241, true);
  // non-task details keep only the allowlisted patch/diff keys
  assert.deepEqual(editMessage.details, { patch: "the patch" });
});

test("hub send/jobs toolResults keep bounded roster details; other hub ops stay stripped", () => {
  const entries = [
    {
      type: "message",
      id: "h1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "hc1",
        toolName: "hub",
        content: [],
        details: {
          op: "send",
          to: "VisualFix",
          receipts: [{ to: "VisualFix", outcome: "injected", extra: "x".repeat(5000) }],
          noise: "dropped",
        },
      },
    },
    {
      type: "message",
      id: "h2",
      parentId: "h1",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "hc2",
        toolName: "hub",
        content: [],
        details: {
          op: "jobs",
          jobs: [{ id: "VisualFix", type: "task", status: "running", label: "VisualFix", durationMs: 1890000, secret: "dropped" }],
        },
      },
    },
    {
      type: "message",
      id: "h3",
      parentId: "h2",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "hc3",
        toolName: "hub",
        content: [],
        details: { op: "list", peers: [], counts: { running: 0 } },
      },
    },
  ];
  const context = buildSessionContext(entries);
  const send = context.messages.find((m) => m.role === "toolResult" && m.toolCallId === "hc1");
  const jobs = context.messages.find((m) => m.role === "toolResult" && m.toolCallId === "hc2");
  const list = context.messages.find((m) => m.role === "toolResult" && m.toolCallId === "hc3");
  assert.ok(send);
  assert.deepEqual(send.details, { op: "send", to: ["VisualFix"], receipts: [{ to: "VisualFix", outcome: "injected" }] });
  assert.ok(jobs);
  assert.deepEqual(jobs.details, { op: "jobs", jobs: [{ id: "VisualFix", type: "task", status: "running", label: "VisualFix", durationMs: 1890000 }] });
  // list carries no chat rendering — nothing allowlisted, details dropped
  assert.ok(list);
  assert.equal("details" in list, false);
});


test("message entries without a message object are skipped, not fatal", () => {
  // Imports and hand-edited files can contain type:"message" entries whose
  // `message` object is missing entirely. Every reader (context build, todo
  // phases, model inference) must skip them instead of throwing.
  const entries = [
    {
      type: "session",
      version: 3,
      id: "s1",
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/tmp",
    },
    {
      type: "message",
      id: "bad1",
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
    },
    userEntry("u1", "bad1", "still readable"),
    {
      type: "message",
      id: "bad2",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: null,
    },
  ];

  const context = buildSessionContext(entries);
  assert.equal(context.messages.length, 1);
  assert.equal(context.messages[0].role, "user");
  assert.deepEqual(context.entryIds, ["u1"]);

  assert.doesNotThrow(() => getTodoPhasesFromEntries(entries, "u1"));
});

test("the parse cache charges a file by its size plus its entries, caches what fits the budget alone, and never lets one file evict a peer", async () => {
  await withAgentDir(async (dir) => {
    // Tiny session to confirm the parse cache works normally.
    const smallPath = writeSessionFile(dir, "2026-01-01_small.jsonl", {
      id: "small",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "small")]);
    getSessionEntries(smallPath);
    assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(smallPath)), true, "normal files cache");

    // A 200 MiB file (sparse: a real header and one message, then zeros) fits the
    // 256 MiB budget by what it is charged, its size plus a little per entry: it is
    // cached like any other file and, the whole cache staying within budget,
    // evicts no peer.
    const sparsePath = join(dir, "2026-01-01_sparse.jsonl");
    writeFileSync(sparsePath, "{\"type\":\"session\",\"version\":3,\"id\":\"sparse\",\"cwd\":\"/tmp\",\"timestamp\":\"2026-01-01T00:00:00.000Z\"}\n"
      + JSON.stringify(userEntry("s1", null, "sparse")) + "\n");
    truncateSync(sparsePath, 200 * 1024 * 1024);
    const sparseEntries = getSessionEntries(sparsePath);
    assert.deepEqual(sparseEntries.map((entry) => entry.id), ["s1"]);
    assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(sparsePath)), true, "a huge file within the budget caches");

    // A file charged over the whole budget is never cached: it would pin the
    // budget for itself and evict every peer on the next insert. Sparse: truncate
    // to budget+1 so stat.size reflects it without materializing it.
    const oversizedPath = join(dir, "2026-01-01_oversized.jsonl");
    writeFileSync(oversizedPath, "{\"type\":\"session\",\"version\":3,\"id\":\"oversized\",\"cwd\":\"/tmp\",\"timestamp\":\"2026-01-01T00:00:00.000Z\"}\n");
    truncateSync(oversizedPath, 256 * 1024 * 1024 + 1);
    getSessionEntries(oversizedPath);
    assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(oversizedPath)), false, "a file over the budget does not cache");
    assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(sparsePath)), true, "a peer is not evicted by an uncached file");

    // Past the load ceiling the loader answers an empty parse: that must not be
    // cached (under the giant's size it would pin the whole budget and evict
    // every peer on the next insert). Sparse: truncate to ceiling+1 so
    // stat.size reflects a 1 GiB file without materializing it.
    const giantPath = join(dir, "2026-01-01_giant.jsonl");
    writeFileSync(giantPath, "{\"type\":\"session\",\"version\":3,\"id\":\"giant\",\"cwd\":\"/tmp\",\"timestamp\":\"2026-01-01T00:00:00.000Z\"}\n");
    truncateSync(giantPath, DISPLAY_LOAD_CEILING + 1);
    getSessionEntries(giantPath);
    assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(giantPath)), false, "giant does not cache");

    // The other files' parses must still be cached (the giant did not evict them).
    assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(smallPath)), true, "peer still cached after giant");
    assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(sparsePath)), true, "sparse still cached after giant");
  });
});

test("getSessionEntriesForDisplay resolves blobs on copies without contaminating the shared cache", async () => {
  await withAgentDir(async (dir) => {
    // A blob-bearing assistant image entry: data is a blob:sha256 ref.
    // The blob store lives under the agent dir (<agent>/blobs/<hash>).
    const blobHash = "a".repeat(64);
    // getBlobsDir() = <agentDir>/blobs — withAgentDir sets agentDir; `dir`
    // is <agentDir>/sessions/-project, so ../.. is the agentDir root.
    const blobDir = join(dir, "..", "..", "blobs");
    mkdirSync(blobDir, { recursive: true });
    writeFileSync(join(blobDir, blobHash), "fake-image-bytes");

    const filePath = writeSessionFile(dir, "2026-01-01_blob.jsonl", {
      id: "blob",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [
      userEntry("u1", null, "show me"),
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: {
          role: "assistant",
          provider: "t",
          model: "m",
          content: [{ type: "image", data: `blob:sha256:${blobHash}`, mimeType: "image/png" }],
        },
      },
    ]);

    // Prime the shared cache WITHOUT blob resolution.
    const cached = getSessionEntries(filePath);
    assert.equal(cached[1].message.content[0].data, `blob:sha256:${blobHash}`, "cache holds the unresolved ref");

    // Display read resolves the blob to inline base64...
    const display = getSessionEntriesForDisplay(filePath);
    assert.equal(
      display[1].message.content[0].data,
      Buffer.from("fake-image-bytes").toString("base64"),
      "display path resolves the blob to base64",
    );
    // ...and leaves the shared cache untouched.
    const cachedAfter = getSessionEntries(filePath);
    assert.equal(cachedAfter[1].message.content[0].data, `blob:sha256:${blobHash}`, "cache is NOT mutated by display read");
    assert.notEqual(cachedAfter[1], display[1], "display read must not share the blob entry object");
  });
});

// ============================================================================
// Targeted invalidation + concurrency (watcher hot-path regression coverage)
// ============================================================================

// Invalidation that lands WHILE a list scan is still in flight must never let
// the stale scan result repopulate the cache (generation gate); callers that
// arrive after the invalidation must start a fresh scan instead of reusing
// the stale in-flight promise.
test("invalidation during an in-flight scan does not repopulate the list cache", async () => {
  await withAgentDir(async (dir) => {
    writeSessionFile(dir, "2026-01-01_gen.jsonl", {
      id: "gen",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "gen")]);

    // Concurrent callers within one generation share one in-flight scan:
    // listAllSessions is async, so each call wraps the shared tracked scan
    // promise in its own async wrapper — the shared scan is observable as an
    // identical result array and a single tracked promise on globalThis.
    const p1 = listAllSessions();
    const sharedScan = globalThis.__piSessionListPromise;
    assert.notEqual(sharedScan, undefined, "listAllSessions must track its in-flight scan");
    const p2 = listAllSessions();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, r2, "concurrent callers must share one in-flight scan (identical result array)");

    // Invalidate SYNCHRONOUSLY after starting a scan, before it settles: the
    // stale result must be discarded by the generation gate.
    invalidateSessionListCache();
    await sharedScan;
    assert.equal(
      globalThis.__piSessionListCache,
      undefined,
      "a scan invalidated mid-flight must not repopulate the cache",
    );

    // A caller after the invalidation starts a NEW scan, not the stale one.
    const staleScan = sharedScan;
    await listAllSessions();
    assert.notEqual(
      globalThis.__piSessionListPromise,
      staleScan,
      "post-invalidation caller must not reuse the stale scan promise",
    );
    const fresh = await listAllSessions();
    assert.ok(fresh.some((s) => s.id === "gen"), "fresh scan sees the session");
    assert.ok(globalThis.__piSessionListCache, "a clean scan repopulates the cache");
  });
});

// The per-file scan memo is keyed on (size, mtimeMs), which a title-slot
// rewrite does NOT change: the 256-byte slot is rewritten in place with equal
// byte length and the mtime restored. Only targeted invalidation of the scan
// memo lets the sidebar pick up the new title.
test("same-size + same-mtime title-slot rewrite is caught by targeted scan invalidation", async () => {
  await withAgentDir(async (dir) => {
    const cwd = join(tmpdir(), "omp-web-missing-project");
    const titleSlot = serializeTitleSlot({ title: "title-original", updatedAt: "2026-01-01T00:00:00.000Z" });
    const body =
      JSON.stringify({ type: "session", version: 3, id: "titled", cwd, timestamp: "2026-01-01T00:00:00.000Z" })
      + "\n"
      + JSON.stringify(userEntry("u1", null, "hello"))
      + "\n";
    const filePath = join(dir, "2026-01-01_titled.jsonl");
    writeFileSync(filePath, titleSlot + body);

    const FIXED_MTIME = new Date("2026-01-02T00:00:00.000Z");
    utimesSync(filePath, FIXED_MTIME, FIXED_MTIME);

    const first = await listAllSessions();
    assert.equal(first.find((s) => s.id === "titled")?.name, "title-original");

    // In-place rewrite, same byte length (both titles are 14 ASCII chars),
    // mtime restored: the (size, mtimeMs) scan key cannot detect this.
    const newSlot = serializeTitleSlot({ title: "title-CHANGED", updatedAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(Buffer.byteLength(newSlot), Buffer.byteLength(titleSlot), "rewrite must keep the slot byte length");
    const fd = openSync(filePath, "r+");
    writeSync(fd, newSlot, 0, Buffer.byteLength(newSlot), 0);
    closeSync(fd);
    utimesSync(filePath, FIXED_MTIME, FIXED_MTIME);

    // Clear only the list TTL cache: the scan memo now serves the stale
    // title — exactly the staleness window the watcher's targeted flush
    // must close.
    invalidateSessionListMeta();
    const stale = await listAllSessions();
    assert.equal(
      stale.find((s) => s.id === "titled")?.name,
      "title-original",
      "scan memo must serve the old title before targeted invalidation",
    );

    // Watcher-style known-path flush: drop the list metadata AND only this
    // file's parse + scan memos.
    invalidateSessionCaches(filePath);
    const fresh = await listAllSessions();
    assert.equal(fresh.find((s) => s.id === "titled")?.name, "title-CHANGED");
  });
});

// Unrelated caches are guaranteed to survive only a known-filename flush.
// Native fs.watch may report fixture creation too, or omit the filename and
// correctly trigger a full flush. Feed the documented known-path contract
// explicitly, while the separate integration case retains real native events.
test("watcher coalesces known-path writes into targeted invalidation, keeping unrelated caches", { timeout: 15000 }, async (t) => {
  await withAgentDir(async (dir) => {
    const cwd = join(tmpdir(), "omp-web-missing-project");
    const fileA = writeSessionFile(dir, "2026-01-01_wa.jsonl", {
      id: "watch-a",
      cwd,
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "a")]);
    const fileB = writeSessionFile(dir, "2026-01-01_wb.jsonl", {
      id: "watch-b",
      cwd,
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "b")]);

    // Prime both per-file parse caches and resolve watch-a's id so the flush
    // path exercises the cached id resolution.
    getSessionEntries(fileA);
    getSessionEntries(fileB);
    assert.equal(await resolveSessionIdByPath(fileA), "watch-a");

    const watcher = new EventEmitter();
    watcher.close = t.mock.fn();
    let onChange;
    const sessionsDir = join(process.env.PI_CODING_AGENT_DIR, "sessions");
    await mockBuiltin(t, "node:fs", { watch: (watchedDir, options, callback) => {
      assert.equal(watchedDir, sessionsDir);
      assert.deepEqual(options, { recursive: true, persistent: false });
      onChange = callback;
      return watcher;
    } });
    const { subscribeSessionFileChanges: subscribeKnownChanges } = await import(`./session-watcher.ts?fresh=${isolatedFresh++}`);
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const notified = [];
    let resolveNotification;
    const notification = new Promise((resolve) => { resolveNotification = resolve; });
    const unsubscribe = subscribeKnownChanges((ids) => {
      notified.push(ids);
      resolveNotification();
    });
    try {
      // Both appends are real; only native scheduling and filenames are
      // controlled. No cache may drop before the debounce window expires.
      appendFileSync(fileA, JSON.stringify(userEntry("u2", "u1", "a2")) + "\n");
      onChange("change", relative(sessionsDir, fileA));
      appendFileSync(fileA, JSON.stringify(userEntry("u3", "u2", "a3")) + "\n");
      onChange("change", relative(sessionsDir, fileA));

      t.mock.timers.tick(249);
      assert.deepEqual(notified, []);
      assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(fileA)), true);
      assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(fileB)), true);
      t.mock.timers.tick(1);
      await notification;
      assert.deepEqual(notified, [["watch-a"]], "both known-path events coalesce into one targeted notification");

      assert.equal(
        globalThis.__ompSessionEntriesCache?.has(sessionPathKey(fileA)),
        false,
        "written session's parse cache must be dropped",
      );
      assert.equal(
        globalThis.__ompSessionEntriesCache?.has(sessionPathKey(fileB)),
        true,
        "unrelated session's parse cache must survive the targeted flush",
      );
      assert.equal(getSessionEntries(fileA).length, 3, "appended entries are visible after invalidation");
    } finally {
      unsubscribe();
    }
    assert.equal(watcher.close.mock.callCount(), 1, "the last subscriber closes its watcher");
  });
});

// Real native delivery is asynchronous; first observe a fixture-write flush
// before priming the cache for the content-change assertions. This does not
// assume that native events carry only one path or always include filenames.
test("native watcher refreshes a session after content appends", { timeout: 15000 }, async (t) => {
  await withAgentDir(async (dir) => {
    const filePath = writeSessionFile(dir, "2026-01-01_native.jsonl", {
      id: "watch-native",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "a")]);
    assert.equal(await resolveSessionIdByPath(filePath), "watch-native");
    const fixture = readFileSync(filePath);
    const notifications = new EventEmitter();
    let nativeReady = false;
    const unsubscribe = subscribeSessionFileChanges((ids) => {
      if (ids.includes("watch-native")) nativeReady = true;
      notifications.emit("change", ids);
    });
    try {
      while (!nativeReady) {
        writeFileSync(filePath, fixture);
        await setImmediate(undefined, { signal: t.signal });
      }
      // Bun drops a native event that follows the previous one within a few milliseconds.
      await new Promise((resolve) => setTimeout(resolve, 50));
      getSessionEntries(filePath);
      assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(filePath)), true);
      const changed = (async () => {
        for (;;) {
          const [ids] = await once(notifications, "change", { signal: t.signal });
          if (ids.includes("watch-native")) return;
        }
      })();
      appendFileSync(filePath, JSON.stringify(userEntry("u2", "u1", "a2")) + "\n");
      appendFileSync(filePath, JSON.stringify(userEntry("u3", "u2", "a3")) + "\n");
      await changed;
      assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(filePath)), false, "written session's parse cache must be dropped");
      assert.equal(getSessionEntries(filePath).length, 3, "appended entries are visible after native invalidation");
    } finally {
      unsubscribe();
    }
  });
});

// The XDG layout ($XDG_DATA_HOME/omp/sessions) is opt-in via the marker
// directory and only applies to the default agent dir, so this test sets it
// up by hand instead of withAgentDir (which pins PI_CODING_AGENT_DIR and
// therefore disables XDG). The watcher used to derive its directory from
// getAgentDir(), so under XDG it watched ~/.omp/agent/sessions — a directory
// the lister never reads — and external session changes never reached the
// sidebar. This test fails on that code: the warm-up loop never sees a
// notification, because no watch is ever placed on the XDG directory.
// XDG layout is Unix-only: getSessionsDir() ignores XDG_DATA_HOME on Windows,
// so the listing never sees this session there. Skip instead of failing.
test("native watcher follows the XDG sessions dir so external changes reach the sidebar", { timeout: 15000, skip: process.platform === "win32" }, async (t) => {
  const xdgRoot = mkdtempSync(join(tmpdir(), "omp-web-xdg-"));
  const xdgSessions = join(xdgRoot, "omp", "sessions", "-project");
  mkdirSync(xdgSessions, { recursive: true });
  const previous = {
    agentDir: process.env.PI_CODING_AGENT_DIR,
    xdg: process.env.XDG_DATA_HOME,
  };
  delete process.env.PI_CODING_AGENT_DIR;
  process.env.XDG_DATA_HOME = xdgRoot;
  invalidateSessionListCache();
  try {
    const filePath = writeSessionFile(xdgSessions, "2026-01-01_xdg.jsonl", {
      id: "watch-xdg",
      cwd: join(tmpdir(), "omp-web-missing-project"),
      timestamp: "2026-01-01T00:00:00.000Z",
    }, [userEntry("u1", null, "a")]);
    // The sidebar listing reads the same directory the watcher must watch.
    assert.equal((await listAllSessions()).some((s) => s.id === "watch-xdg"), true);
    assert.equal(await resolveSessionIdByPath(filePath), "watch-xdg");
    const fixture = readFileSync(filePath);
    const notifications = new EventEmitter();
    let nativeReady = false;
    const unsubscribe = subscribeSessionFileChanges((ids) => {
      if (ids.includes("watch-xdg")) nativeReady = true;
      notifications.emit("change", ids);
    });
    try {
      while (!nativeReady) {
        writeFileSync(filePath, fixture);
        await setImmediate(undefined, { signal: t.signal });
      }
      // Bun drops a native event that follows the previous one within a few milliseconds.
      await new Promise((resolve) => setTimeout(resolve, 50));
      getSessionEntries(filePath);
      assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(filePath)), true);
      const changed = (async () => {
        for (;;) {
          const [ids] = await once(notifications, "change", { signal: t.signal });
          if (ids.includes("watch-xdg")) return;
        }
      })();
      appendFileSync(filePath, JSON.stringify(userEntry("u2", "u1", "a2")) + "\n");
      appendFileSync(filePath, JSON.stringify(userEntry("u3", "u2", "a3")) + "\n");
      await changed;
      assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(filePath)), false, "written session's parse cache must be dropped");
      assert.equal(getSessionEntries(filePath).length, 3, "appended entries are visible after native invalidation");
    } finally {
      unsubscribe();
    }
  } finally {
    for (const [key, value] of [
      ["PI_CODING_AGENT_DIR", previous.agentDir],
      ["XDG_DATA_HOME", previous.xdg],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateSessionListCache();
    rmSync(xdgRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// High-cost read dedup + oversize cache hygiene (TODO §2)
// ============================================================================

const DISPLAY_LOAD_CEILING = 1024 * 1024 * 1024; // MAX_SESSION_LOAD_BYTES

// A cached small file that grows past the load ceiling can never match its
// (size, mtime) cache key again — the stale entry must be dropped when the
// 413 gate fires, not left to linger until LRU eviction.
test("oversize cache entry is dropped when a cached file outgrows the load ceiling", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-oversize-"));
  try {
    const filePath = join(dir, "grown.jsonl");
    writeFileSync(filePath, [
      JSON.stringify({ type: "session", version: 3, id: "grown", cwd: dir, timestamp: "2026-01-01T00:00:00.000Z" }),
      JSON.stringify(userEntry("u1", null, "small")),
    ].join("\n") + "\n");

    // Prime the parse cache.
    assert.equal(getSessionEntries(filePath).length, 1);
    assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(filePath)), true);

    // Grow to past the load ceiling (sparse truncate — no real bytes written).
    truncateSync(filePath, DISPLAY_LOAD_CEILING + 1);

    // Sync display read: 413 semantics preserved AND the stale entry is gone.
    assert.throws(() => getSessionEntriesForDisplay(filePath), SessionFileTooLargeError);
    assert.equal(
      globalThis.__ompSessionEntriesCache?.has(sessionPathKey(filePath)),
      false,
      "stale cache entry must be dropped at the 413 gate",
    );

    // Async display read: same 413 semantics, same cleanup.
    await assert.rejects(
      () => getSessionEntriesForDisplayAsync(filePath),
      SessionFileTooLargeError,
      "async display read must preserve the structured 413",
    );
    assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(filePath)), false);
    assert.equal(
      globalThis.__ompEntriesInFlight?.size ?? 0,
      0,
      "a rejected read must not linger in the in-flight map",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Concurrent same-tick display reads for one file must share ONE parse: both
// callers resolve to the identical entry array (separate parses would produce
// distinct arrays), and the in-flight bookkeeping clears after settling.
test("concurrent display reads share one in-flight parse", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-dedup-"));
  try {
    const filePath = join(dir, "shared.jsonl");
    writeFileSync(filePath, [
      JSON.stringify({ type: "session", version: 3, id: "shared", cwd: dir, timestamp: "2026-01-01T00:00:00.000Z" }),
      JSON.stringify(userEntry("u1", null, "hello")),
      JSON.stringify(assistantEntry("a1", "u1", "world")),
    ].join("\n") + "\n");

    // Two calls in the same tick, before any microtask runs.
    const p1 = getSessionEntriesForDisplayAsync(filePath);
    const p2 = getSessionEntriesForDisplayAsync(filePath);

    // The second call must have joined the first one's parse, not started
    // its own (and the map entry is visible while the parse is pending).
    assert.equal(globalThis.__ompEntriesInFlight?.size, 1, "exactly one in-flight parse");

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.length, 2);
    // The transform returns a fresh array per caller, but the entries inside
    // come from the ONE shared parse: separate parses would produce distinct
    // entry objects.
    assert.equal(r1[0], r2[0], "entries must come from the same shared parse");
    assert.equal(r1[1], r2[1], "entries must come from the same shared parse");
    assert.equal(
      globalThis.__ompEntriesInFlight?.size,
      0,
      "in-flight entry must be removed once the parse settles",
    );

    // A settled file is a stat cache hit afterwards: no in-flight entry.
    const again = await getSessionEntriesForDisplayAsync(filePath);
    assert.equal(again.length, 2);
    assert.equal(globalThis.__ompEntriesInFlight?.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Distinct files must not collide in the dedup map, and a rejection (here:
// the 413 gate) must not poison a later read after the file shrank back.
test("dedup is per-file and rejections are not memoized", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-dedup2-"));
  try {
    const fileA = join(dir, "a.jsonl");
    const fileB = join(dir, "b.jsonl");
    for (const [filePath, id] of [[fileA, "a"], [fileB, "b"]]) {
      writeFileSync(filePath, [
        JSON.stringify({ type: "session", version: 3, id, cwd: dir, timestamp: "2026-01-01T00:00:00.000Z" }),
        JSON.stringify(userEntry("u1", null, id)),
      ].join("\n") + "\n");
    }

    const [ra, rb] = await Promise.all([
      getSessionEntriesForDisplayAsync(fileA),
      getSessionEntriesForDisplayAsync(fileB),
    ]);
    assert.equal(ra.length, 1);
    assert.equal(rb.length, 1);
    assert.equal(ra[0].message.content, "a");
    assert.equal(rb[0].message.content, "b");
    assert.equal(globalThis.__ompEntriesInFlight?.size, 0);

    // Oversize B past the ceiling, then shrink it back: the first (oversize)
    // read rejects, the second (shrunk) read succeeds — no memoized failure.
    truncateSync(fileB, DISPLAY_LOAD_CEILING + 1);
    await assert.rejects(() => getSessionEntriesForDisplayAsync(fileB), SessionFileTooLargeError);
    truncateSync(fileB, 0);
    writeFileSync(fileB, [
      JSON.stringify({ type: "session", version: 3, id: "b", cwd: dir, timestamp: "2026-01-01T00:00:00.000Z" }),
      JSON.stringify(userEntry("u1", null, "shrunk-back")),
    ].join("\n") + "\n");
    const recovered = await getSessionEntriesForDisplayAsync(fileB);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].message.content, "shrunk-back");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("history catch-up pages persisted IDs contiguously without resolving old blobs", async (t) => {
  await withAgentDir(async (dir) => {
    const hash = "b".repeat(64);
    const blobDir = join(dir, "..", "..", "blobs");
    mkdirSync(blobDir, { recursive: true });
    const blobPath = join(blobDir, hash);
    writeFileSync(blobPath, "old image");
    const filePath = writeSessionFile(dir, "2026-01-01_catch-up.jsonl", {
      id: "catch-up", cwd: dir, timestamp: "2026-01-01T00:00:00.000Z",
    }, [
      { ...userEntry("image", null, ""), message: { role: "user", content: [{ type: "image", data: `blob:sha256:${hash}`, mimeType: "image/png" }] } },
      userEntry("repeat-1", "image", "same"),
      userEntry("repeat-2", "repeat-1", "same"),
      assistantEntry("answer", "repeat-2", "answer"),
    ]);
    const blobReads = [];
    const originalRead = fs.readFileSync;
    await mockBuiltin(t, "node:fs", { readFileSync: (path, ...args) => {
      if (String(path) === blobPath) blobReads.push(String(path));
      return originalRead(path, ...args);
    } });
    const { getSessionHistoryPage: readPage } = await import(`./session-reader.ts?fresh=${isolatedFresh++}`);
    const first = readPage(filePath, null, 1);
    assert.deepEqual(blobReads, [blobPath], "positive control: the observer sees a real image-page blob read");
    blobReads.length = 0;
    assert.equal(first.history.mode, "replace");
    assert.equal(first.history.hasMore, true);
    assert.deepEqual(first.history.context.entryIds, ["image"]);
    assert.equal(first.history.context.messages[0].content[0].data, Buffer.from("old image").toString("base64"));
    assert.equal(getSessionEntries(filePath)[0].message.content[0].data, `blob:sha256:${hash}`);
    const second = readPage(filePath, first.history.cursor, 2);
    assert.equal(second.history.mode, "append");
    assert.equal(second.history.baseEntryId, "image");
    assert.deepEqual(second.history.context.entryIds, ["repeat-1", "repeat-2"]);
    assert.deepEqual(second.history.context.messages.map((message) => message.content), ["same", "same"]);
    assert.equal(second.history.hasMore, true);
    const third = readPage(filePath, second.history.cursor, 2);
    assert.deepEqual(third.history.context.entryIds, ["answer"]);
    assert.equal(third.history.hasMore, false);
    assert.equal(third.history.context.model.modelId, "test-model", "page metadata describes the whole selected context");
    const quiet = readPage(filePath, third.history.cursor, 2);
    assert.equal(quiet.history.mode, "append");
    assert.deepEqual(quiet.history.context.entryIds, []);
    assert.deepEqual(quiet.history.cursor, third.history.cursor);
    assert.deepEqual(blobReads, [], "delivered image prefixes must not perform blob I/O on later pages");
  });
});

test("preserves native entry correlation through cached deferred reads and compacted indexed history", async () => {
  await withAgentDir(async (dir) => {
    const filePath = writeSessionFile(dir, "native-correlation.jsonl", {
      id: "native-correlation", cwd: dir, timestamp: "2026-01-01T00:00:00.000Z",
    }, [
      { ...userEntry("user", null, "same request"), clientMessageId: "client-user" },
      {
        type: "custom_message", id: "custom", parentId: "user",
        timestamp: "2026-01-01T00:00:01.000Z", customType: "skill",
        content: "same expansion", display: true, clientMessageId: "client-custom",
      },
      userEntry("legacy-user", "custom", "same request"),
      {
        type: "custom_message", id: "legacy-custom", parentId: "legacy-user",
        timestamp: "2026-01-01T00:00:02.000Z", customType: "skill",
        content: "same expansion", display: true,
      },
      {
        type: "custom", id: "resolution", parentId: "legacy-custom",
        timestamp: "2026-01-01T00:00:03.000Z", customType: "client-message-resolution",
        data: { clientMessageIds: ["client-withdrawn"] },
      },
    ]);
    const visible = [
      ["user", "user", "client-user"],
      ["custom", "custom", "client-custom"],
      ["legacy-user", "user", undefined],
      ["legacy-custom", "custom", undefined],
    ];
    const assertCorrelation = (context, expectedVisible, expectedPersisted) => {
      assert.deepEqual(context.messages.map((message, index) => [
        context.entryIds[index], message.role, message.clientMessageId,
      ]), expectedVisible);
      assert.equal(context.entryIds.length, context.messages.length);
      assert.deepEqual([...(context.persistedClientMessageIds ?? [])].sort(), expectedPersisted);
      assert.deepEqual(context.resolvedClientMessageIds, ["client-withdrawn"]);
    };
    const persisted = ["client-custom", "client-user"];
    assertCorrelation(buildSessionContext(getSessionEntriesForDisplay(filePath)), visible, persisted);
    const deferred = { deferThinking: true, deferToolResultImages: true };
    assertCorrelation(buildSessionContext(
      await getSessionEntriesForDisplayAsync(filePath, { skipToolResultImages: true }),
      undefined, deferred,
    ), visible, persisted);
    assertCorrelation(getSessionHistoryPage(filePath, null, 200, undefined, deferred).history.context, visible, persisted);
    assertCorrelation(getSessionHistoryPage(filePath, null, 200, undefined, deferred).history.context, visible, persisted);

    appendFileSync(filePath, JSON.stringify({
      type: "compaction", id: "summary", parentId: "resolution",
      timestamp: "2026-01-01T00:00:04.000Z", summary: "condensed",
      firstKeptEntryId: "custom", tokensBefore: 100,
    }) + "\n");
    const compactedVisible = [["summary", "custom", undefined], ...visible.slice(1)];
    assertCorrelation(buildSessionContext(
      await getSessionEntriesForDisplayAsync(filePath), undefined, deferred,
    ), compactedVisible, persisted);
    const compacted = getSessionHistoryPage(filePath, null, 200, undefined, deferred);
    assertCorrelation(compacted.history.context, compactedVisible, persisted);
    const caughtUp = getSessionHistoryPage(filePath, compacted.history.cursor, 200, undefined, deferred);
    assertCorrelation(caughtUp.history.context, [], persisted);
    assert.equal(caughtUp.history.hasMore, false);
  });
});

test("a client-message-entry journal attaches valid origin on the active branch only", async () => {
  await withAgentDir(async (dir) => {
    const origin = {
      v: 1, kind: "session", sentAt: "2026-11-15T12:41:00.000Z",
      session: {
        id: "source", name: "Source", hostId: "local", hostLabel: "This machine",
        tool: "send_to_session", delivery: "prompt",
      },
    };
    const journal = (id, parentId, entryId, clientMessageId, messageOrigin) => ({
      type: "custom", id, parentId, timestamp: "2026-01-01T00:00:01.000Z",
      customType: "client-message-entry",
      data: { clientMessageId, entryId, ...(messageOrigin === undefined ? {} : { origin: messageOrigin }) },
    });
    const forged = userEntry("root", null, "root");
    forged.message.origin = origin;
    const filePath = writeSessionFile(dir, "journal-correlation.jsonl", {
      id: "journal-correlation", cwd: dir, timestamp: "2026-01-01T00:00:00.000Z",
    }, [
      forged,
      userEntry("active", "root", "active"),
      journal("active-journal", "active", "active", "client-active", origin),
      userEntry("malformed", "active-journal", "malformed"),
      journal("malformed-journal", "malformed", "malformed", "client-malformed", { v: 2, kind: "session" }),
      { ...userEntry("inline", "malformed-journal", "inline"), clientMessageId: "client-inline" },
      userEntry("abandoned", "root", "abandoned"),
      journal("abandoned-journal", "abandoned", "abandoned", "client-abandoned", {
        ...origin, session: { ...origin.session, name: "Abandoned" },
      }),
    ]);
    const leaf = "inline";
    const expected = [
      ["root", undefined, undefined],
      ["active", "client-active", origin],
      ["malformed", "client-malformed", undefined],
      ["inline", "client-inline", undefined],
    ];
    const check = (context) => {
      assert.deepEqual(context.messages.map((message, index) => [
        context.entryIds[index], message.clientMessageId, message.origin,
      ]), expected);
      assert.deepEqual([...context.persistedClientMessageIds].sort(), ["client-active", "client-inline", "client-malformed"]);
    };
    check(buildSessionContext(getSessionEntriesForDisplay(filePath), leaf));
    check(getSessionHistoryPage(filePath, null, 200, leaf).history.context);
  });
});

test("persisted history catch-up resets after unknown cursors, branch changes and compaction", async () => {
  await withAgentDir(async (dir) => {
    const entries = [
      userEntry("root", null, "root"),
      assistantEntry("left", "root", "left"),
      assistantEntry("right", "root", "right"),
    ];
    const filePath = writeSessionFile(dir, "2026-01-01_reset.jsonl", {
      id: "catch-up-reset", cwd: dir, timestamp: "2026-01-01T00:00:00.000Z",
    }, entries);
    const left = getSessionHistoryPage(filePath, null, 200, "left");
    const right = getSessionHistoryPage(filePath, left.history.cursor, 200, "right");
    assert.equal(right.history.mode, "replace");
    assert.deepEqual(right.history.context.entryIds, ["root", "right"]);
    assert.equal(right.leafId, "right");
    const unknown = getSessionHistoryPage(filePath, { firstEntryId: "root", lastEntryId: "missing" }, 200);
    assert.equal(unknown.history.mode, "replace");
    assert.equal(unknown.history.baseEntryId, null);
    appendFileSync(filePath, JSON.stringify({
      type: "compaction", id: "summary", parentId: "right", timestamp: "2026-01-01T00:00:04.000Z",
      summary: "condensed", firstKeptEntryId: "right", tokensBefore: 100,
    }) + "\n");
    const compacted = getSessionHistoryPage(filePath, right.history.cursor, 200);
    assert.equal(compacted.history.mode, "replace");
    assert.deepEqual(compacted.history.context.entryIds, ["summary", "right"]);
    assert.equal(compacted.history.context.messages[0].content, "condensed");
    const transcript = getSessionHistoryPage(filePath, compacted.history.cursor, 200, undefined, { includePreCompaction: true });
    assert.equal(transcript.history.mode, "replace");
    assert.deepEqual(transcript.history.context.entryIds, ["root", "right", "summary"]);
  });
});

test("history pages seek only new bodies even above the raw-cache budget", async (t) => {
  await withAgentDir(async (dir) => {
    const entries = [
      assistantEntry("page-one", null, "前文 ".repeat(1000)),
      assistantEntry("page-two", "page-one", "second"),
      assistantEntry("page-three", "page-two", "third"),
    ];
    const filePath = writeSessionFile(dir, "indexed.jsonl", {
      id: "indexed", cwd: dir, timestamp: "2026-01-01T00:00:00.000Z",
    }, entries);
    const fds = new Set();
    const reads = [];
    const touchedBodies = new Set();
    const entryIds = new Set(entries.map((entry) => entry.id));
    const original = { open: fs.openSync, close: fs.closeSync, read: fs.readSync, stat: fs.statSync, fstat: fs.fstatSync, parse: JSON.parse };
    // Report a >256 MiB file, but perform every observed read on the small
    // physical fixture. Both stat paths describe the same artificial version.
    const reported = (stat) => Object.assign(stat, { size: 256 * 1024 * 1024 + 1 });
    await mockBuiltin(t, "node:fs", {
      openSync: (path, ...args) => {
        const fd = original.open(path, ...args);
        if (String(path) === filePath) fds.add(fd);
        return fd;
      },
      closeSync: (fd) => { fds.delete(fd); return original.close(fd); },
      statSync: (path, ...args) => {
        const stat = original.stat(path, ...args);
        return String(path) === filePath ? reported(stat) : stat;
      },
      fstatSync: (fd, ...args) => {
        const stat = original.fstat(fd, ...args);
        return fds.has(fd) ? reported(stat) : stat;
      },
      readSync: (fd, buffer, offset, length, position) => {
        const count = original.read(fd, buffer, offset, length, position);
        if (fds.has(fd) && count > 0) reads.push({ position, count, text: buffer.subarray(offset, offset + count).toString("utf8") });
        return count;
      },
    });
    const parseMock = t.mock.method(JSON, "parse", (text, ...args) => {
        const value = original.parse(text, ...args);
        if (value?.type === "message" && entryIds.has(value.id)) {
          const content = value.message.content;
          Object.defineProperty(value.message, "content", {
            enumerable: true, configurable: true,
            get() { touchedBodies.add(value.id); return content; },
          });
        }
        return value;
    });
    t.after(() => parseMock.mock.restore());
    const { getSessionHistoryPage: readPage } = await import(`./session-reader.ts?fresh=${isolatedFresh++}`);
    const first = readPage(filePath, null, 1);
    assert.ok(reads.some((read) => read.position === null && read.text.includes('"page-three"')), "positive control: index construction scanned the real fixture");
    assert.deepEqual([...touchedBodies], ["page-one"], "indexing does not transform off-page bodies");
    assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(filePath)) ?? false, false, "oversized raw bodies are never cached");
    let cursor = first.history.cursor;
    const messages = [...first.history.context.messages];
    for (const id of ["page-two", "page-three"]) {
      reads.length = 0;
      touchedBodies.clear();
      const page = readPage(filePath, cursor, 1);
      assert.equal(page.history.mode, "append");
      assert.deepEqual(page.history.context.entryIds, [id]);
      assert.deepEqual([...touchedBodies], [id], "delivered bodies must not be converted again");
      assert.ok(reads.length > 0, "positive control: each uncached page body was read from disk");
      assert.ok(reads.every((read) => Number.isInteger(read.position) && read.position > 0), "later pages seek, never scan from the start");
      const readEntries = reads.map((read) => original.parse(read.text));
      assert.deepEqual(readEntries.map((entry) => entry.id), [id], "only requested JSONL bodies are read");
      messages.push(...page.history.context.messages);
      cursor = page.history.cursor;
    }
    assert.deepEqual(messages, buildSessionContext(entries).messages);
    reads.length = 0;
    touchedBodies.clear();
    const quiet = readPage(filePath, cursor, 1);
    assert.deepEqual(quiet.history.context.messages, []);
    assert.deepEqual(reads, [], "an unchanged completed cursor needs no body I/O");
    assert.deepEqual([...touchedBodies], []);
  });
});

test("active-context boundaries reuse the history index without reading or hydrating bodies", async (t) => {
  await withAgentDir(async (dir) => {
    const hash = "c".repeat(64);
    const blobDir = join(dir, "..", "..", "blobs");
    mkdirSync(blobDir, { recursive: true });
    const blobPath = join(blobDir, hash);
    writeFileSync(blobPath, "boundary image");
    const entries = [
      userEntry("omitted", null, "old context"),
      { ...userEntry("image", "omitted", ""), message: { role: "user", content: [{ type: "image", data: `blob:sha256:${hash}`, mimeType: "image/png" }] } },
      { type: "compaction", id: "summary", parentId: "image", summary: "condensed", firstKeptEntryId: "image", tokensBefore: 50 },
      assistantEntry("inactive", "summary", "other branch"),
      assistantEntry("active", "summary", "current branch"),
    ];
    const filePath = writeSessionFile(dir, "boundary.jsonl", { id: "boundary", cwd: dir }, entries);
    const expected = buildSessionContext(getSessionEntriesForDisplay(filePath)).entryIds;
    assert.deepEqual(expected, ["summary", "image", "active"]);
    invalidateSessionCaches(filePath);
    const fds = new Set();
    const reads = [];
    const blobReads = [];
    const touchedBodies = new Set();
    const original = { open: fs.openSync, close: fs.closeSync, read: fs.readSync, readFile: fs.readFileSync, parse: JSON.parse };
    await mockBuiltin(t, "node:fs", {
      openSync: (path, ...args) => {
        const fd = original.open(path, ...args);
        if (String(path) === filePath) fds.add(fd);
        return fd;
      },
      closeSync: (fd) => { fds.delete(fd); return original.close(fd); },
      readSync: (fd, buffer, offset, length, position) => {
        const count = original.read(fd, buffer, offset, length, position);
        if (fds.has(fd) && count > 0) reads.push({ position, count });
        return count;
      },
      readFileSync: (path, ...args) => {
        if (String(path) === blobPath) blobReads.push(String(path));
        return original.readFile(path, ...args);
      },
    });
    const parseMock = t.mock.method(JSON, "parse", (text, ...args) => {
        const value = original.parse(text, ...args);
        if (value?.type === "message" && entries.some((entry) => entry.id === value.id)) {
          const content = value.message.content;
          Object.defineProperty(value.message, "content", {
            enumerable: true, configurable: true,
            get() { touchedBodies.add(value.id); return content; },
          });
        }
        return value;
    });
    t.after(() => parseMock.mock.restore());
    const { getSessionContextBoundary: readBoundary, getSessionHistoryPage: readPage } = await import(`./session-reader.ts?fresh=${isolatedFresh++}`);
    assert.deepEqual(readBoundary(filePath), { entryIds: expected });
    assert.ok(reads.some((read) => read.position === null), "positive control: a cold boundary scans the real file");
    assert.deepEqual([...touchedBodies], [], "index projection does not hydrate message content");
    assert.deepEqual(blobReads, [], "even a cold boundary does not resolve blobs");
    assert.equal(globalThis.__ompSessionEntriesCache?.has(sessionPathKey(filePath)) ?? false, false);
    reads.length = 0;
    const page = readPage(filePath, null, 200);
    assert.deepEqual(page.history.context.entryIds, expected);
    assert.equal(page.history.context.messages[1].content[0].data, Buffer.from("boundary image").toString("base64"));
    assert.deepEqual(blobReads, [blobPath], "positive control: the page really reads its image blob");
    assert.deepEqual([...touchedBodies], ["image", "active"], "positive control: the page really converts its bodies");
    assert.ok(reads.length > 0 && reads.every((read) => read.position > 0), "the page reuses the boundary index and seeks bodies");
    reads.length = 0;
    blobReads.length = 0;
    touchedBodies.clear();
    assert.deepEqual(readBoundary(filePath), { entryIds: expected });
    assert.deepEqual(reads, [], "an unchanged boundary performs no transcript-body I/O");
    assert.deepEqual(blobReads, []);
    assert.deepEqual([...touchedBodies], []);
  });
});

test("active-context boundaries refresh after append and prefix rewrites, including file growth", async () => {
  await withAgentDir(async (dir) => {
    const header = { id: "boundary-changes", cwd: dir };
    const entries = [userEntry("root", null, "first"), userEntry("child", "root", "second")];
    const filePath = writeSessionFile(dir, "boundary-changes.jsonl", header, entries);
    assert.deepEqual(getSessionContextBoundary(filePath).entryIds, ["root", "child"]);
    entries.push(userEntry("appended", "child", "third"));
    appendFileSync(filePath, JSON.stringify(entries.at(-1)) + "\n");
    assert.deepEqual(getSessionContextBoundary(filePath).entryIds, ["root", "child", "appended"]);
    const before = statSync(filePath);
    entries[1] = userEntry("other", null, "rewritten branch with a longer body");
    entries[2].parentId = "other";
    writeSessionFile(dir, "boundary-changes.jsonl", header, entries);
    assert.ok(statSync(filePath).size > before.size, "the prefix rewrite grows the file; growth is not append-only evidence");
    assert.deepEqual(getSessionContextBoundary(filePath).entryIds, ["other", "appended"]);
    const rewritten = statSync(filePath);
    entries[1].id = "fresh";
    entries[2].parentId = "fresh";
    writeSessionFile(dir, "boundary-changes.jsonl", header, entries);
    utimesSync(filePath, rewritten.atime, rewritten.mtime);
    assert.equal(statSync(filePath).size, rewritten.size);
    assert.deepEqual(getSessionContextBoundary(filePath).entryIds, ["fresh", "appended"]);
    assert.deepEqual(getSessionHistoryPage(filePath, null, 200).history.context, buildSessionContext(entries));
  });
});

test("indexed pages trim the same Unicode line whitespace as the lenient full reader", async () => {
  await withAgentDir(async (dir) => {
    const entries = [userEntry("one", null, "first"), assistantEntry("two", "one", "second")];
    const filePath = join(dir, "trimmed.jsonl");
    writeFileSync(filePath, [
      JSON.stringify({ type: "session", version: 3, id: "trimmed", cwd: dir }),
      "\ufeff" + JSON.stringify(entries[0]) + "\u00a0",
      "{torn write",
      "\u2003" + JSON.stringify(entries[1]) + "\ufeff",
    ].join("\r\n"));
    const expected = buildSessionContext(getSessionEntriesForDisplay(filePath));
    assert.deepEqual(expected.entryIds, ["one", "two"]);
    assert.deepEqual(getSessionContextBoundary(filePath), { entryIds: expected.entryIds });
    assert.deepEqual(getSessionHistoryPage(filePath, null, 200).history.context, expected);
  });
});

test("indexed pages concatenate to full Unicode/CRLF compaction and branch context", async () => {
  await withAgentDir(async (dir) => {
    const phases = [{ name: "最新", tasks: [{ content: "finish", status: "completed" }] }];
    const entries = [
      userEntry("root", null, "漢字 ".repeat(300_000)),
      { type: "compaction", id: "old-summary", parentId: "root", timestamp: "2026-01-01T00:00:00.000Z", summary: "旧 summary", firstKeptEntryId: "root", tokensBefore: 500 },
      { type: "thinking_level_change", id: "thinking", parentId: "old-summary", thinkingLevel: "high", configured: "auto" },
      { type: "model_change", id: "model", parentId: "thinking", model: "provider/model/with/slashes", role: "default" },
      { type: "custom", customType: "user_todo_edit", id: "todo", parentId: "model", data: { phases } },
      { type: "branch_summary", id: "branch-summary", parentId: "todo", timestamp: "2026-01-01T00:00:00.000Z", summary: "旁支" },
      { type: "message", id: "invalid-message", parentId: "branch-summary" },
      { type: "compaction", id: "new-summary", parentId: "invalid-message", timestamp: "2026-01-01T00:00:01.000Z", summary: "最新 summary", firstKeptEntryId: "old-summary", tokensBefore: 1000, tokensAfter: 50, method: "manual" },
      assistantEntry("left", "new-summary", "左"),
      assistantEntry("right", "new-summary", "右"),
    ];
    const filePath = join(dir, "unicode.jsonl");
    const records = [
      { type: "session", version: 3, id: "unicode", cwd: dir },
      ...entries,
    ];
    // The first body spans scanner chunks; CRLF and an unterminated last line
    // make byte offsets differ from both JS character and LF-only offsets.
    writeFileSync(filePath, serializeTitleSlot({ title: "題名", updatedAt: "2026-01-01T00:00:00.000Z" })
      + records.map((entry) => JSON.stringify(entry)).join("\r\n"));
    for (const leafId of ["left", "right", "missing"]) {
      for (const includePreCompaction of [false, true]) {
        const options = { includePreCompaction, deferThinking: true, deferToolResultImages: true };
        const expected = buildSessionContext(getSessionEntriesForDisplay(filePath), leafId, options);
        const actual = { ...expected, messages: [], entryIds: [] };
        let cursor = null;
        for (;;) {
          const { history, tipId, leafId: selectedLeaf } = getSessionHistoryPage(filePath, cursor, 2, leafId, options);
          assert.equal(tipId, "right");
          assert.equal(selectedLeaf, leafId === "missing" ? "right" : leafId);
          assert.deepEqual(history.context.todoPhases, leafId === "missing" ? [] : phases);
          assert.deepEqual(history.context.model, expected.model);
          assert.equal(history.context.thinkingLevel, "high");
          assert.equal(history.context.configuredThinkingLevel, "auto");
          assert.equal(history.context.observedThinkingLevel, "high");
          actual.messages.push(...history.context.messages);
          actual.entryIds.push(...history.context.entryIds);
          if (!history.hasMore) break;
          cursor = history.cursor;
        }
        assert.deepEqual(actual, expected);
      }
    }
  });
});

test("indexed legacy pages preserve migrations and compaction links without reassigning IDs", async () => {
  await withAgentDir(async (dir) => {
    for (const version of [1, 2]) {
      const entries = [
        userEntry("root", null, "旧 request"),
        { ...userEntry("hook", "root", "legacy hook"), message: { role: "hookMessage", customType: "hook", content: "legacy hook", display: false } },
        { type: "compaction", id: "summary", parentId: "hook", timestamp: "2026-01-01T00:00:00.000Z", summary: "short", firstKeptEntryId: "hook", firstKeptEntryIndex: 2, tokensBefore: 50 },
        assistantEntry("answer", "summary", "response"),
      ];
      if (version === 1) for (const entry of entries) { delete entry.id; delete entry.parentId; }
      const filePath = join(dir, `v${version}.jsonl`);
      writeFileSync(filePath, [
        { type: "session", version, id: `legacy-${version}`, cwd: dir },
        ...entries,
      ].map((entry) => JSON.stringify(entry)).join("\n"));
      const expected = buildSessionContext(getSessionEntriesForDisplay(filePath));
      const pages = [];
      let cursor = null;
      for (;;) {
        const { history } = getSessionHistoryPage(filePath, cursor, 1);
        assert.equal(history.mode, cursor ? "append" : "replace");
        pages.push(history);
        if (!history.hasMore) break;
        cursor = history.cursor;
      }
      const messages = pages.flatMap((page) => page.context.messages);
      const ids = pages.flatMap((page) => page.context.entryIds);
      // v1 has no persisted IDs: native-compatible migration assigns fresh
      // IDs on a cold load, but those IDs and firstKept links survive paging.
      assert.equal(messages[0].details.firstKeptEntryId, ids[1]);
      if (version === 1) expected.messages[0].details.firstKeptEntryId = ids[1];
      else assert.deepEqual(ids, expected.entryIds);
      assert.deepEqual(messages, expected.messages);
      assert.equal(new Set(ids).size, ids.length);
      assert.deepEqual(getSessionHistoryPage(filePath, pages.at(-1).cursor, 1).history.context.messages, []);
      assert.deepEqual(getSessionContextBoundary(filePath).entryIds, ids, "boundary and pages share migrated IDs");
    }
  });
});

test("history offsets invalidate for append, same-size rewrite, replacement, truncation and explicit invalidation", async () => {
  await withAgentDir(async (dir) => {
    const filePath = writeSessionFile(dir, "changing.jsonl", { id: "changing", cwd: dir }, [
      userEntry("one", null, "original"),
      userEntry("two", "one", "version-one"),
    ]);
    const initial = getSessionHistoryPage(filePath, null, 1);
    const before = statSync(filePath);
    const header = JSON.stringify({ type: "session", version: 3, id: "changing", cwd: dir });
    const body = (text) => [header, JSON.stringify(userEntry("one", null, "original")), JSON.stringify(userEntry("two", "one", text))].join("\n") + "\n";
    // A write with the original mtime still changes ctime.
    writeFileSync(filePath, body("version-two"));
    utimesSync(filePath, before.atime, before.mtime);
    assert.equal(getSessionHistoryPage(filePath, initial.history.cursor, 1).history.context.messages[0].content, "version-two");
    const replacement = join(dir, "replacement.jsonl");
    writeFileSync(replacement, body("version-new"));
    utimesSync(replacement, before.atime, before.mtime);
    renameSync(replacement, filePath);
    assert.equal(getSessionHistoryPage(filePath, initial.history.cursor, 1).history.context.messages[0].content, "version-new");
    appendFileSync(filePath, JSON.stringify(userEntry("three", "two", "appended")) + "\n");
    const appended = getSessionHistoryPage(filePath, { firstEntryId: "one", lastEntryId: "two" }, 1);
    assert.deepEqual(appended.history.context.entryIds, ["three"]);
    writeFileSync(filePath, header + "\n" + JSON.stringify(userEntry("one", null, "original")) + "\n");
    const truncated = getSessionHistoryPage(filePath, appended.history.cursor, 1);
    assert.equal(truncated.history.mode, "replace");
    assert.deepEqual(truncated.history.context.entryIds, ["one"]);
    invalidateSessionCaches(filePath);
    assert.deepEqual(getSessionHistoryPage(filePath, null, 1).history.context.messages, truncated.history.context.messages);
    truncateSync(filePath, DISPLAY_LOAD_CEILING + 1);
    assert.throws(() => getSessionHistoryPage(filePath, null, 1), SessionFileTooLargeError);
    writeFileSync(filePath, body("after-shrink"));
    assert.equal(getSessionHistoryPage(filePath, initial.history.cursor, 1).history.context.messages[0].content, "after-shrink");
  });
});

test("an over-budget metadata index is not retained and does not evict cached peers", async (t) => {
  // 33 MiB of text is 66 MiB of UTF-16 on the heap: past the whole 64 MiB index budget, however few its entries.
  const bigContent = "x".repeat(33 * 1024 * 1024);
  await withAgentDir(async (dir) => {
    const peer = writeSessionFile(dir, "peer.jsonl", { id: "peer", cwd: dir }, [
      userEntry("peer-one", null, "first"), userEntry("peer-two", "peer-one", "second"),
    ]);
    const filePath = writeSessionFile(dir, "large-metadata.jsonl", { id: "large-metadata", cwd: dir }, [
      { type: "custom", customType: "user_todo_edit", id: "todo", parentId: null, data: {
        phases: [{ name: "large", tasks: [{ content: bigContent, status: "pending" }] }],
      } },
      userEntry("one", "todo", "first"), userEntry("two", "one", "second"),
    ]);
    let scannedBytes = 0;
    const originalRead = fs.readSync;
    await mockBuiltin(t, "node:fs", { readSync: (fd, buffer, offset, length, position) => {
      const count = originalRead(fd, buffer, offset, length, position);
      // Whole-file scans: the loader's sequential chunks and the indexer's positioned 1 MiB chunks; a page's own
      // row reads are a few hundred bytes.
      if (position === null || length >= 1024 * 1024) scannedBytes += count;
      return count;
    } });
    const { getSessionHistoryPage: readPage } = await import(`./session-reader.ts?fresh=${isolatedFresh++}`);
    const peerFirst = readPage(peer, null, 1);
    scannedBytes = 0;
    const first = readPage(filePath, null, 1);
    assert.ok(scannedBytes >= statSync(filePath).size, "positive control: the real metadata-heavy fixture was scanned");
    scannedBytes = 0;
    const second = readPage(filePath, first.history.cursor, 1);
    assert.deepEqual(second.history.context.entryIds, ["two"], "the memory bound never truncates history");
    assert.equal(second.history.context.todoPhases[0].tasks[0].content.length, bigContent.length, "metadata is returned in full, not clipped to fit the cache");
    assert.ok(scannedBytes >= statSync(filePath).size, "UTF-16 metadata larger than the entire 64 MiB index budget is not retained");
    scannedBytes = 0;
    assert.deepEqual(readPage(peer, peerFirst.history.cursor, 1).history.context.entryIds, ["peer-two"]);
    assert.equal(scannedBytes, 0, "an uncacheable file must not evict an unrelated reusable index");
  });
});

test("history never advances a cursor through offsets invalidated during a real page read", async (t) => {
  await withAgentDir(async (dir) => {
    const filePath = writeSessionFile(dir, "race.jsonl", { id: "race", cwd: dir }, [
      userEntry("one", null, "first"), userEntry("two", "one", "second"),
    ]);
    const first = getSessionHistoryPage(filePath, null, 1);
    const originalRead = fs.readSync;
    let changed = false;
    await mockBuiltin(t, "node:fs", { readSync: (fd, buffer, offset, length, position) => {
      const count = originalRead(fd, buffer, offset, length, position);
      if (!changed && position !== null && buffer.subarray(offset, offset + count).toString("utf8").includes('"id":"two"')) {
        changed = true;
        appendFileSync(filePath, JSON.stringify(userEntry("three", "two", "newer")) + "\n");
      }
      return count;
    } });
    const { getSessionHistoryPage: readPage } = await import(`./session-reader.ts?fresh=${isolatedFresh++}`);
    assert.throws(() => readPage(filePath, first.history.cursor, 1), /Session changed/);
    assert.equal(changed, true, "positive control: mutation happened inside the actual page read");
    const recovered = readPage(filePath, first.history.cursor, 2);
    assert.equal(recovered.history.mode, "append");
    assert.deepEqual(recovered.history.context.entryIds, ["two", "three"]);
  });
});

test("streamed line ranges count physical UTF-8 bytes across chunks, CRLF and malformed bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-line-ranges-"));
  try {
    const first = Buffer.from("a".repeat(1024 * 1024 - 1) + "界\r\n");
    const invalid = Buffer.from([0xff, 0x0d, 0x0a]);
    const last = Buffer.from("末尾");
    const body = Buffer.concat([first, invalid, last]);
    const filePath = join(dir, "lines.jsonl");
    writeFileSync(filePath, body);
    const lines = [];
    forEachFileLineSync(filePath, (line, offset, length) => lines.push({ line, offset, length }));
    assert.deepEqual(lines.map(({ offset, length }) => [offset, length]), [
      [0, first.length - 1],
      [first.length, invalid.length - 1],
      [first.length + invalid.length, last.length],
    ]);
    for (const { line, offset, length } of lines) {
      assert.equal(line, body.subarray(offset, offset + length).toString("utf8"), "a sought range decodes to the exact streamed line");
    }
    assert.ok(lines[0].line.endsWith("界\r"), "multi-byte character split across chunks is preserved");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("default leaf resolution honors activeLeafId on trailing out-of-band entries", async () => {
  await withAgentDir(async (dir) => {
    const oldTodos = [{ name: "Early", tasks: [{ content: "done", status: "completed" }] }];
    const newTodos = [{ name: "Latest", tasks: [{ content: "ship", status: "in_progress" }] }];
    const entries = [
      userEntry("u1", null, "first prompt"),
      assistantEntry("a1", "u1", "first reply"),
      { type: "custom", customType: "user_todo_edit", id: "todo1", parentId: "a1", timestamp: "2026-01-01T00:00:02.000Z", data: { phases: oldTodos } },
      { type: "thinking_level_change", id: "think1", parentId: "todo1", timestamp: "2026-01-01T00:00:03.000Z", configured: "low", thinkingLevel: "low" },
      userEntry("u2", "think1", "second prompt"),
      assistantEntry("a2", "u2", "second reply"),
      { type: "custom", customType: "user_todo_edit", id: "todo2", parentId: "a2", timestamp: "2026-01-01T00:00:06.000Z", data: { phases: newTodos } },
      { type: "thinking_level_change", id: "think2", parentId: "todo2", timestamp: "2026-01-01T00:00:07.000Z", configured: "high", thinkingLevel: "high" },
      // Background model_usage entries that finish late against earlier parents carry activeLeafId.
      { type: "model_usage", id: "mu1", parentId: "a1", activeLeafId: "think2", timestamp: "2026-01-01T00:05:00.000Z", purpose: "memory" },
      { type: "model_usage", id: "mu2", parentId: "todo1", activeLeafId: "think2", timestamp: "2026-01-01T00:06:00.000Z", purpose: "task-label" },
    ];
    const filePath = writeSessionFile(dir, "active-leaf.jsonl", { id: "active-leaf", cwd: dir }, entries);

    assert.equal(getLeafEntryId(entries), "think2");
    const expectedIds = ["u1", "a1", "u2", "a2"];

    const full = buildSessionContext(entries);
    assert.deepEqual(full.entryIds, expectedIds);
    assert.deepEqual(full.todoPhases, newTodos);
    assert.equal(full.thinkingLevel, "high");
    assert.equal(full.configuredThinkingLevel, "high");

    const summary = buildSessionContextSummary(entries);
    assert.equal(summary.messageCount, expectedIds.length);
    assert.equal(summary.thinkingLevel, "high");

    assert.deepEqual(getTodoPhasesFromEntries(entries), newTodos);
    assert.deepEqual(getSessionContextBoundary(filePath).entryIds, expectedIds);

    const page = getSessionHistoryPage(filePath, null, 200);
    assert.equal(page.tipId, "think2");
    assert.equal(page.leafId, "think2");
    assert.deepEqual(page.history.context.entryIds, expectedIds);
    assert.deepEqual(page.history.context.todoPhases, newTodos);
    assert.equal(page.history.context.thinkingLevel, "high");

    // Explicitly viewing an earlier branch still works while tipId remains the active leaf.
    const historical = getSessionHistoryPage(filePath, null, 200, "a1");
    assert.equal(historical.tipId, "think2");
    assert.equal(historical.leafId, "a1");
    assert.deepEqual(historical.history.context.entryIds, ["u1", "a1"]);

    // Unknown leafId falls back to activeLeafId, not the trailing out-of-band entry.
    const missing = getSessionHistoryPage(filePath, null, 200, "missing");
    assert.equal(missing.tipId, "think2");
    assert.equal(missing.leafId, "think2");
    assert.deepEqual(missing.history.context.entryIds, expectedIds);
  });
});

test("activeLeafId null and dangling targets match omp resolveSessionLeafId semantics", async () => {
  await withAgentDir(async (dir) => {
    // Explicit activeLeafId: null keeps an empty active leaf (e.g. after resetLeaf).
    const resetEntries = [
      userEntry("u1", null, "earlier"),
      { type: "model_usage", id: "mu-reset", parentId: "u1", activeLeafId: null, timestamp: "2026-01-01T00:01:00.000Z" },
    ];
    const resetFile = writeSessionFile(dir, "active-leaf-null.jsonl", { id: "active-leaf-null", cwd: dir }, resetEntries);
    assert.equal(getLeafEntryId(resetEntries), null);
    assert.deepEqual(buildSessionContext(resetEntries).entryIds, []);
    assert.deepEqual(getTodoPhasesFromEntries(resetEntries), []);
    assert.deepEqual(getSessionContextBoundary(resetFile).entryIds, []);
    const resetPage = getSessionHistoryPage(resetFile, null, 200);
    assert.equal(resetPage.tipId, null);
    assert.equal(resetPage.leafId, null);
    assert.deepEqual(resetPage.history.context.entryIds, []);

    // A dangling activeLeafId falls back to the last self-selected entry, skipping out-of-band entries.
    const danglingEntries = [
      userEntry("u1", null, "first"),
      assistantEntry("a1", "u1", "reply"),
      { type: "model_usage", id: "mu-side", parentId: "u1", activeLeafId: "a1", timestamp: "2026-01-01T00:01:00.000Z" },
      { type: "model_usage", id: "mu-dangling", parentId: "u1", activeLeafId: "deleted-leaf", timestamp: "2026-01-01T00:02:00.000Z" },
    ];
    const danglingFile = writeSessionFile(dir, "active-leaf-dangling.jsonl", { id: "active-leaf-dangling", cwd: dir }, danglingEntries);
    assert.equal(getLeafEntryId(danglingEntries), "a1");
    assert.deepEqual(buildSessionContext(danglingEntries).entryIds, ["u1", "a1"]);
    const danglingPage = getSessionHistoryPage(danglingFile, null, 200);
    assert.equal(danglingPage.tipId, "a1");
    assert.equal(danglingPage.leafId, "a1");
    assert.deepEqual(danglingPage.history.context.entryIds, ["u1", "a1"]);
  });
});

// The index advanced by appends must read exactly what a fresh whole-file build reads. A seeded generator appends
// random entry kinds step by step — in torn pieces, with blank, CRLF and malformed lines, branches and leaf markers —
// and after every step compares the leaf, the projected tree, the active context and the navigation summary under
// every display flag with today's whole-file composition, while the bytes read must be the appended suffix alone.
test("an index advanced by appended entries reads the session exactly as a fresh build, step by step, under every display flag", async (t) => {
  let seed = 0x20261229;
  const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const words = ["harbor", "lantern", "quill", "meadow", "cinder", "falcon", "ember", "tundra", "willow", "compass", "pebble", "saffron"];
  const text = (chars) => Array.from({ length: Math.ceil(chars / 7) }, () => pick(words)).join(" ").slice(0, chars);
  const origin = {
    v: 1, kind: "session", sentAt: "2026-11-15T12:41:00.000Z",
    session: { id: "source", name: "Source", hostId: "local", hostLabel: "This machine", tool: "send_to_session", delivery: "prompt" },
  };
  const flagSets = [
    {}, { deferThinking: true }, { deferToolResultImages: true }, { deferBodies: true },
    { deferThinking: true, deferToolResultImages: true, deferBodies: true },
  ];
  await withAgentDir(async (dir) => {
    const { projectTreeForResponse } = await import(`./hosts/session-ops.ts?fresh=${isolatedFresh++}`);
    const filePath = writeSessionFile(dir, "2026-01-01_steps.jsonl", { id: "steps", cwd: dir, timestamp: "2026-01-01T00:00:00.000Z" });
    let scanBytes = 0;
    let allBytes = 0;
    const originalRead = fs.readSync;
    await mockBuiltin(t, "node:fs", { readSync: (fd, buffer, offset, length, position) => {
      const count = originalRead(fd, buffer, offset, length, position);
      allBytes += count;
      // Whole-file scans: the loader's sequential chunks and the indexer's positioned 1 MiB chunks.
      if (position === null || length >= 1024 * 1024) scanBytes += count;
      return count;
    } });

    let counter = 0;
    const ids = [];
    const userIds = [];
    const callIds = [];
    const stamp = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++counter)).toISOString();
    function randomEntry(parentId) {
      const id = `e${counter}`;
      const base = { type: "message", id, parentId, timestamp: stamp() };
      const kind = pick([
        "user", "user", "assistant", "toolResult", "toolResult", "bigToolResult", "todoResult", "compaction", "label",
        "model_change", "thinking_level_change", "mode_change", "todo", "journal", "resolution", "branch_summary",
        "custom_message", "leaf_marker", "blobImage",
      ]);
      switch (kind) {
        case "user": {
          userIds.push(id);
          const content = rnd() < 0.3 ? text(40) : [{ type: "text", text: text(rnd() < 0.2 ? 9000 : 60) }];
          return { ...base, message: { role: "user", content, timestamp: Date.parse(base.timestamp) } };
        }
        case "assistant": {
          const blocks = [{ type: "thinking", thinking: rnd() < 0.15 ? "   " : text(300) }, { type: "text", text: text(120) }];
          const mine = [];
          for (let i = 0, n = Math.floor(rnd() * 3); i < n; i++) {
            const toolCallId = `call-${id}-${i}`;
            mine.push(toolCallId);
            blocks.push({ type: "toolCall", toolCallId, toolName: pick(["read", "edit", "bash"]), input: rnd() < 0.2 ? { path: "/src/big.ts", content: text(2500) } : { command: text(30) } });
          }
          callIds.push(...mine);
          return { ...base, message: rnd() < 0.1
            ? { role: "assistant", content: text(80), timestamp: Date.parse(base.timestamp) }
            : { role: "assistant", provider: "test", model: rnd() < 0.5 ? "model-a" : "model-b", content: blocks, stopReason: mine.length ? "toolUse" : "stop",
              usage: { input: 10, output: 5 }, timestamp: Date.parse(base.timestamp) } };
        }
        case "toolResult":
        case "bigToolResult": {
          const big = kind === "bigToolResult";
          return { ...base, message: { role: "toolResult", toolCallId: callIds.length ? pick(callIds) : `call-missing-${id}`, toolName: pick(["read", "edit", "bash"]),
            isError: rnd() < 0.2, content: [{ type: "text", text: text(big ? 12000 : 200) }],
            ...(rnd() < 0.3 ? { details: { diff: text(big ? 9000 : 100), patch: text(50), extra: text(30) } } : {}), timestamp: Date.parse(base.timestamp) } };
        }
        case "todoResult":
          return { ...base, message: { role: "toolResult", toolCallId: `call-todo-${id}`, toolName: "todo", isError: false, content: "ok",
            details: { phases: [{ name: "Phase", tasks: [{ content: text(40), status: "in_progress" }] }] }, timestamp: Date.parse(base.timestamp) } };
        case "compaction":
          // A compaction without its kept-entry link (the key absent) must stay without it.
          return { ...base, type: "compaction", summary: text(400), ...(rnd() < 0.2 ? {} : { firstKeptEntryId: userIds.length ? pick(userIds) : null }), tokensBefore: 900, tokensAfter: 100 };
        case "label":
          return { ...base, type: "label", targetId: ids.length ? pick(ids) : id, label: rnd() < 0.2 ? "" : pick(["checkpoint", "retry", "plan"]) };
        case "model_change":
          return rnd() < 0.5
            ? { ...base, type: "model_change", model: pick(["provider-one/model-x", "model-y"]), role: "default" }
            : { ...base, type: "model_change", provider: "test", modelId: "fallback-model", resolvedModelIsFallback: rnd() < 0.5 };
        case "thinking_level_change":
          return { ...base, type: "thinking_level_change", thinkingLevel: pick(["low", "high"]), configured: rnd() < 0.3 ? null : pick(["auto", "high"]) };
        case "mode_change":
          return { ...base, type: "mode_change", mode: pick(["goal", "goal_paused"]), data: { goal: { text: text(80), enabled: rnd() < 0.7 } } };
        case "todo":
          return { ...base, type: "custom", customType: "user_todo_edit", data: { phases: [{ name: "Phase", tasks: [{ content: text(40), status: "pending" }, { content: text(40), status: "done" }] }] } };
        case "journal": {
          const target = userIds.length ? pick(userIds) : id;
          return { ...base, type: "custom", customType: "client-message-entry", data: { clientMessageId: `cm-${id}`, entryId: target, ...(rnd() < 0.7 ? { origin } : {}) } };
        }
        case "resolution":
          return { ...base, type: "custom", customType: "client-message-resolution", data: { clientMessageIds: [`cm-${pick(ids)}`, "not-an-id"] } };
        case "branch_summary":
          return { ...base, type: "branch_summary", fromId: userIds.length ? pick(userIds) : id, summary: rnd() < 0.2 ? "" : text(300) };
        case "custom_message":
          return { ...base, type: "custom_message", customType: "skill", content: text(400), display: rnd() < 0.5, details: { skill: "skill" } };
        case "leaf_marker":
          return { type: "model_usage", id, parentId: null, activeLeafId: ids.length ? pick(ids) : null, timestamp: stamp() };
        default:
          return { ...base, message: { role: "toolResult", toolCallId: `call-image-${id}`, toolName: "read", isError: false,
            content: [{ type: "image", data: `blob:sha256:${id.padStart(64, "0")}`, mimeType: "image/png" }, { type: "text", text: "frame" }], timestamp: Date.parse(base.timestamp) } };
      }
    }

    /** One step's new bytes: one to three entries, as whole lines or torn. */
    let torn = null;
    let toreLastStep = false;
    /** Whether written text holds a line that is valid JSON but not a record: the loader keeps such a line as it is, so the index defers to a whole-file read. */
    const nonRecord = (written) => written.split("\n").some((line) => {
      if (line.trim() === "") return false;
      try {
        const value = JSON.parse(line.trim());
        return typeof value !== "object" || value === null || Array.isArray(value);
      } catch {
        return false; // malformed: both readers skip it
      }
    });
    function appendStep() {
      let leaf = ids.at(-1) ?? null;
      const lines = [];
      for (let i = 0, n = 1 + Math.floor(rnd() * 3); i < n; i++) {
        const entry = randomEntry(ids.length && rnd() < 0.2 ? pick(ids) : leaf);
        ids.push(entry.id);
        leaf = entry.id;
        lines.push(JSON.stringify(entry));
      }
      const noise = rnd();
      if (noise < 0.08) lines.push("");
      else if (noise < 0.12) lines.push("   ");
      else if (noise < 0.16) lines.push("{not json");
      else if (noise < 0.2) lines.push(pick(["42", "[1,2]", "\"text\""]));
      else if (noise < 0.24) lines.push(JSON.stringify({ type: "session", version: 3, id: "steps", cwd: dir })); // a header line omp never repeats; the loader drops it
      const body = lines.map((line) => `${line}${rnd() < 0.1 ? "\r" : ""}\n`).join("");
      let written = body;
      if (torn !== null) {
        appendFileSync(filePath, torn + body);
        written = torn + body;
        torn = null;
      } else if (rnd() < 0.25) {
        // Torn write: the last line reaches the file cut (either mid-JSON or whole but without its LF) and completes next step.
        const lastStart = body.lastIndexOf("\n", body.length - 2) + 1;
        // A non-record noise line is never split: each half alone is malformed, which both readers skip.
        const cut = nonRecord(body.slice(lastStart)) ? lastStart
          : rnd() < 0.5 ? lastStart + Math.floor(rnd() * 10) : body.length - 1;
        appendFileSync(filePath, body.slice(0, cut));
        torn = body.slice(cut);
        written = body.slice(0, cut);
      } else {
        appendFileSync(filePath, body);
      }
      // After a torn write the completing bytes may or may not be provably an append; either way the read must match.
      const step = { bytes: Buffer.byteLength(written), doubtful: nonRecord(written), afterTorn: toreLastStep };
      toreLastStep = torn !== null;
      return step;
    }

    async function assertReadsAlike(step, doubtful, afterTorn = false) {
      // Only the first read of a step can meet a change: the rest share what it indexed.
      let rebuild = doubtful;
      for (const flags of flagSets) {
        for (const meta of [false, true]) {
          scanBytes = 0;
          const read = await readSessionIndexed(filePath, { ...flags, meta });
          const scanned = scanBytes;
          const wholeFile = rebuild;
          const mayRebuild = afterTorn;
          rebuild = false;
          afterTorn = false;
          const entries = await getSessionEntriesForDisplayAsync(filePath, { skipToolResultImages: flags.deferToolResultImages });
          const leafId = getLeafEntryId(entries);
          const fresh = {
            leafId,
            tree: projectTreeForResponse(buildSessionTree(entries)),
            context: meta ? null : buildSessionContext(entries, leafId, flags),
            summary: meta ? buildSessionContextSummary(entries, leafId, flags) : null,
          };
          assert.deepStrictEqual({ leafId: read.leafId, tree: projectTreeForResponse(read.tree), context: read.context, summary: read.summary }, fresh,
            `step ${step}: ${JSON.stringify(flags)} meta=${meta}`);
          if (wholeFile) assert.ok(scanned > 0, `step ${step}: a non-record line sends the index to a whole-file read`);
          else if (!mayRebuild) assert.equal(scanned, 0, `step ${step}: an append must not scan the file again`);
        }
      }
    }

    // The cold read indexes the whole (empty) file once; from here on only suffixes.
    await readSessionIndexed(filePath, { deferThinking: false, deferToolResultImages: false, meta: false });
    let doubtfulSteps = 0;
    for (let step = 1; step <= 80; step++) {
      const { bytes, doubtful, afterTorn } = appendStep();
      allBytes = 0;
      await assertReadsAlike(step, doubtful, afterTorn);
      assert.ok(allBytes >= bytes, `step ${step}: the appended suffix was read`);
      if (doubtful) doubtfulSteps++;
    }
    // Whatever was torn last completes, and the finished file reads the same.
    if (torn !== null) appendFileSync(filePath, torn);
    await assertReadsAlike("final", nonRecord(torn ?? ""));
    assert.ok(ids.length > 80, `generated ${ids.length} entries`);
    assert.ok(doubtfulSteps > 0, `${doubtfulSteps} steps appended a non-record line`);
  });
});
