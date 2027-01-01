import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { sessionOps, slimTreeForResponse } = await import("./session-ops.ts");
const { invalidateSessionListCache } = await import("../session-reader.ts");
const { savedRowsText, savedTreeText } = await import("../saved-check.ts");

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

// ---- The saved-copy check (`?tree=slim`, `?saved=`): the browser's side is reproduced here by hand. ----

const SAVED_ID = "33333333-4444-4555-8666-777777777777";
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const stamp = (seconds) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const user = (id, parentId, content, seconds) => ({ type: "message", id, parentId, timestamp: stamp(seconds), message: { role: "user", content } });
const assistant = (id, parentId, content, seconds) => ({ type: "message", id, parentId, timestamp: stamp(seconds), message: { role: "assistant", provider: "test", model: "m", content } });
const image = { type: "image", data: "QUJDRA==", mimeType: "image/png" };

/** A chat with a tool call and its result (both with an image), a journal line for one message and an abandoned
 *  branch. Its tip's rows are u1 a1 r1 a2 u2 a3 u3 a4. */
function chatLines() {
  return [
    { type: "session", version: 3, id: SAVED_ID, cwd: tmpdir(), timestamp: stamp(0) },
    user("u1", null, [{ type: "text", text: "look at this   image" }, image], 1),
    assistant("a1", "u1", [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "/tmp/a.txt" } }], 2),
    { type: "message", id: "r1", parentId: "a1", timestamp: stamp(3), message: { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "file   body" }, image] } },
    assistant("b1", "r1", "abandoned after the tool, a branch nobody kept, with text past the slim cut", 4),
    assistant("a2", "r1", [{ type: "text", text: "all   good" }], 5),
    user("u2", "a2", "second prompt", 6),
    { type: "custom", id: "j2", parentId: "u2", timestamp: stamp(7), customType: "client-message-entry", data: { clientMessageId: "cm-2", entryId: "u2", origin: { v: 1, kind: "session" } } },
    assistant("a3", "j2", "left answer", 8),
    assistant("b3", "j2", "right answer", 9),
    user("u3", "a3", "third prompt", 11),
    assistant("a4", "u3", "done", 12),
  ];
}

/** The chat as the session list sees it. */
function writeChat(lines) {
  const dir = join(process.env.PI_CODING_AGENT_DIR, "sessions", "-project");
  writeFileSync(join(dir, "2026-01-01_saved.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  invalidateSessionListCache();
}

/** What the route sends for a read: its JSON, parsed, as the browser gets it. */
const overTheWire = async (extra) => {
  const result = await sessionOps.readSession(SAVED_ID, { deferThinking: false, deferMedia: false, slimTree: true, ...extra });
  assert.equal(result.ok, true);
  return JSON.parse(JSON.stringify(result.value));
};

/** The check the browser stores with a copy of `answer`: its hash of the first `count` rows and of the tree. */
function checkOf(answer, count = answer.context.entryIds.length) {
  return { count, rows: sha256(savedRowsText(answer.context.entryIds, answer.context.messages, count)), tree: sha256(savedTreeText(answer.tree)) };
}

/** `completeSavedAnswer`: the copy's rows (and tree, when the answer left it out) in front of the answer's own. */
function complete(answer, copy) {
  assert.equal(typeof answer.savedCount, "number", "the answer is a saved one");
  const { savedCount, savedTree, ...rest } = answer;
  return {
    ...rest,
    tree: savedTree ? copy.tree : answer.tree,
    context: {
      ...answer.context,
      entryIds: [...copy.context.entryIds.slice(0, savedCount), ...answer.context.entryIds],
      messages: [...copy.context.messages.slice(0, savedCount), ...answer.context.messages],
    },
  };
}

test("saved copy: at every cut point the answer and the copy are the whole answer", () => withAgentDir(async () => {
  writeChat(chatLines());
  const whole = await overTheWire();
  assert.deepEqual(whole.context.entryIds, ["u1", "a1", "r1", "a2", "u2", "a3", "u3", "a4"]);
  assert.equal(whole.context.messages[4].clientMessageId, "cm-2", "the journal line is in the rows");
  assert.equal(whole.context.messages[0].content[1].type, "image");
  assert.equal(whole.info.messageCount, 8);

  for (let count = 1; count <= 8; count++) {
    const answer = await overTheWire({ saved: checkOf(whole, count) });
    assert.equal(answer.savedCount, count);
    assert.equal(answer.savedTree, true, "the tree is the same whatever the cut");
    assert.deepEqual(answer.tree, []);
    assert.deepEqual([answer.context.entryIds, answer.context.messages], [whole.context.entryIds.slice(count), whole.context.messages.slice(count)]);
    assert.equal(answer.info.messageCount, 8, "info is the whole context's");
    assert.equal(answer.info.firstMessage, whole.info.firstMessage);
    assert.deepStrictEqual(complete(answer, whole), whole, `cut ${count}`);
  }

  // The same chat again with a compaction: the summary row first, the earlier tool rows gone.
  const compacted = [...chatLines(), { type: "compaction", id: "c1", parentId: "a4", timestamp: stamp(13), summary: "condensed", firstKeptEntryId: "u2", tokensBefore: 100 }];
  writeChat(compacted);
  const after = await overTheWire();
  assert.deepEqual(after.context.entryIds, ["c1", "u2", "a3", "u3", "a4"]);
  for (let count = 1; count <= 5; count++) {
    const answer = await overTheWire({ saved: checkOf(after, count) });
    assert.deepStrictEqual(complete(answer, after), after, `compacted, cut ${count}`);
  }

  // A full tree (no `tree=slim`) is copied and compared as what it is.
  const fullTree = await overTheWire({ slimTree: false });
  assert.ok(JSON.stringify(fullTree.tree).length > JSON.stringify(after.tree).length, "the slim tree is the smaller one");
  const fromFull = await overTheWire({ slimTree: false, saved: checkOf(fullTree, 5) });
  assert.equal(fromFull.savedTree, true);
  assert.deepStrictEqual(complete(fromFull, fullTree), fullTree);
  assert.equal((await overTheWire({ slimTree: false, saved: { ...checkOf(fullTree, 5), tree: sha256(savedTreeText(after.tree)) } })).savedTree, undefined,
    "the copy's slim tree is not the full tree");
}));

test("saved copy: the same first rows are left out, whatever was appended after them", () => withAgentDir(async () => {
  const base = chatLines();
  writeChat(base);
  const copy = await overTheWire();
  const grown = await (async () => {
    writeChat([...base, user("u5", "a4", "and more", 13)]);
    return overTheWire({ saved: checkOf(copy) });
  })();
  assert.deepEqual([grown.savedCount, grown.savedTree, grown.context.entryIds, grown.tree.length], [8, undefined, ["u5"], 1]);
  assert.deepStrictEqual(complete(grown, copy), await overTheWire());

  // Rows equal, tree not: an out-of-band entry (the leaf stays a4) is a node of the tree only.
  writeChat([...base, { type: "model_change", id: "m1", parentId: "a4", timestamp: stamp(13), model: "test/m2", role: "default", activeLeafId: "a4" }]);
  const reshapen = await overTheWire({ saved: checkOf(copy) });
  assert.deepEqual([reshapen.savedCount, reshapen.savedTree, reshapen.context.entryIds, reshapen.tree.length], [8, undefined, [], 1]);
  assert.deepStrictEqual(complete(reshapen, copy), await overTheWire());
}));

test("saved copy: any other first rows, a shorter chat or a wrong count is the whole answer", () => withAgentDir(async () => {
  const base = chatLines();
  writeChat(base);
  const copy = await overTheWire();
  const check = checkOf(copy);
  const compaction = { type: "compaction", id: "c1", parentId: "a4", timestamp: stamp(13), summary: "condensed", firstKeptEntryId: "u2", tokensBefore: 100 };
  writeChat([...base, compaction]);
  const compactedCopy = await overTheWire();
  const others = [
    ["edited text, same length", base.map((entry) => entry.id === "u3" ? { ...entry, message: { ...entry.message, content: "third prompT" } } : entry), check],
    ["a journal line for an old row", [...base, { type: "custom", id: "j9", parentId: "a4", timestamp: stamp(13), customType: "client-message-entry", data: { clientMessageId: "cm-1", entryId: "u1" } }], check],
    ["a journal line leaving the path", [...base, assistant("z3", "u2", "no journal on this path", 13)], checkOf(copy, 5)],
    ["a branch switch", [...base, assistant("x3", "j2", "the other side", 13)], check],
    ["a branch switch under a shorter copy", [...base, assistant("x3", "j2", "the other side", 13)], checkOf(copy, 6)],
    ["a compaction", [...base, compaction], check],
    ["the chat before the compacted one", base, checkOf(compactedCopy)],
    ["a count past the rows", base, { ...check, count: 9 }],
    ["a count the hash is not of", base, { ...checkOf(copy, 4), count: 5 }],
    ["another rows hash", base, { ...check, rows: "0".repeat(64) }],
    ["no check at all", base, null],
  ];
  for (const [what, lines, saved] of others) {
    writeChat(lines);
    const answer = await overTheWire({ saved });
    assert.equal(Object.hasOwn(answer, "savedCount"), false, what);
    assert.equal(Object.hasOwn(answer, "savedTree"), false, what);
  }
}));

/** `BranchNavigator`'s label and role for every node of a response tree, as the component computes them. */
function navigatorLabels(tree) {
  const isMessageEntry = (entry) => entry.type === "message" && "message" in entry;
  const messagePreview = (entry) => {
    if (!isMessageEntry(entry)) return undefined;
    const content = entry.message.content;
    let text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.filter((block) => typeof block === "object" && block !== null && block.type === "text" && typeof block.text === "string").map((block) => block.text).join(" ")
        : "";
    text = text.replace(/\s+/g, " ").trim();
    if (text.length > 40) text = `${text.slice(0, 40)}…`;
    if (!text) text = entry.message.role === "assistant" ? "[assistant]" : "message";
    const role = entry.message.role === "user" || entry.message.role === "assistant" ? entry.message.role : undefined;
    return { ...(role ? { role } : {}), text };
  };
  const compress = (node) => {
    let current = node;
    let branchPreview = current.branchPreview;
    let labelEntry = current.entry;
    if (isMessageEntry(current.entry)) {
      branchPreview ??= messagePreview(current.entry);
      labelEntry = current.entry;
    }
    while (current.children.length === 1) {
      current = current.children[0];
      branchPreview ??= current.branchPreview ?? messagePreview(current.entry);
      if (!isMessageEntry(labelEntry) && isMessageEntry(current.entry)) labelEntry = current.entry;
    }
    return { branchPreview, labelEntry };
  };
  const labels = [];
  const visit = (node) => {
    const { branchPreview, labelEntry } = compress(node);
    labels.push([node.entry.id, branchPreview?.text ?? messagePreview(labelEntry)?.text ?? labelEntry.type, branchPreview?.role ?? labelEntry.message?.role ?? null]);
    node.children.forEach(visit);
  };
  tree.forEach(visit);
  return labels;
}

test("slim tree: the navigator draws the same labels, and a full read after it is unchanged", () => withAgentDir(async () => {
  writeChat(chatLines());
  const full = await overTheWire({ slimTree: false });
  const slim = await overTheWire();
  assert.ok(JSON.stringify(full.tree).includes('"type":"image"'), "the whole entries carry their images");
  assert.ok(JSON.stringify(slim.tree).length < JSON.stringify(full.tree).length, "the slim tree is the smaller one");
  assert.doesNotMatch(JSON.stringify(slim.tree), /"type":"(image|toolCall|toolResult)"/, "only type, id, parent, time, role and text are left");
  assert.notStrictEqual(slim.tree[0].entry, full.tree[0].entry, "a new entry object, not the index's cut down");
  // Everything but the entries is the same tree.
  const shape = (nodes) => nodes.map((node) => ({ ...node, entry: node.entry.id, children: shape(node.children) }));
  assert.deepStrictEqual(shape(slim.tree), shape(full.tree));
  assert.deepEqual(navigatorLabels(slim.tree), navigatorLabels(full.tree));
  const entries = [];
  const walk = (nodes) => nodes.forEach((node) => { entries.push(node.entry); walk(node.children); });
  walk(slim.tree);
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry).slice(0, 4), ["type", "id", "parentId", "timestamp"]);
    if (entry.message) assert.ok(entry.message.content.length <= 60);
  }
  assert.ok(entries.some((entry) => entry.message?.content.length === 60), "a long message is cut");
  // Works with the navigation shape, and the shared entries it cut were left as they were.
  const meta = await overTheWire({ meta: true });
  assert.equal(meta.context, null);
  assert.deepEqual(meta.tree, slim.tree);
  assert.deepStrictEqual(await overTheWire({ slimTree: false }), full);
}));

test("slim tree: every kind of message text gives the navigator the same label as the whole entry", () => {
  const collapsed = (content) => (typeof content === "string" ? content : Array.isArray(content)
    ? content.filter((block) => typeof block === "object" && block !== null && block.type === "text" && typeof block.text === "string").map((block) => block.text).join(" ")
    : "").replace(/\s+/g, " ").trim();
  const messages = [
    { role: "user", content: "plain string" },
    { role: "user", content: "x".repeat(40) },
    { role: "user", content: "x".repeat(41) },
    { role: "user", content: `${"a".repeat(39)} ${"b".repeat(30)}` },
    { role: "user", content: `${"a".repeat(40)} ${"b".repeat(30)}` },
    { role: "user", content: `${"a".repeat(59)} ${"b".repeat(10)}` },
    { role: "user", content: `${"a".repeat(60)} ${"b".repeat(10)}` },
    { role: "user", content: `${"a".repeat(61)} ${"b".repeat(10)}` },
    { role: "user", content: "word ".repeat(13) },
    { role: "assistant", content: [{ type: "text", text: "one" }, { type: "toolCall", id: "c", name: "bash", arguments: { command: "ls -la" } }, { type: "text", text: "two\n\nthree\t tabs " }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "hm" }, { type: "toolCall", id: "c", name: "bash", arguments: {} }] },
    { role: "assistant", content: [{ type: "text", text: 5 }, { type: "text" }, null, "text"] },
    { role: "user", content: [] },
    { role: "user", content: "   \n\t " },
    { role: "user", content: [{ type: "image", data: "QUJDRA==", mimeType: "image/png" }] },
    { role: "user", content: [{ type: "text", text: `${"a".repeat(59)}\n${"b".repeat(10)}` }] },
    { role: "user", content: " tabs\tand   spaces " },
  ];
  const chain = messages.map((message, index) => ({ entry: { type: "message", id: `m${index}`, parentId: `m${index - 1}`, timestamp: stamp(1), message }, children: [] }));
  for (let index = chain.length - 1; index > 0; index--) chain[index - 1].children.push(chain[index]);
  const tree = [
    { ...chain[0], label: "named", branchPreview: { role: "user", text: "kept" } },
    { entry: { type: "compaction", id: "c1", parentId: null, timestamp: stamp(1), summary: "s", firstKeptEntryId: "m0", tokensBefore: 1 }, children: [], compressedEntryIds: ["m7"] },
    { entry: { type: "label", id: "l1", parentId: null, timestamp: stamp(1), targetId: "m0", label: "x" }, children: [chain[3]] },
  ];
  const before = structuredClone(tree);
  const slim = slimTreeForResponse(tree);
  assert.deepStrictEqual(tree, before, "the given nodes and their entries are not touched");
  assert.notStrictEqual(slim[0].entry, tree[0].entry);
  assert.deepEqual(navigatorLabels(slim), navigatorLabels(tree));
  assert.deepEqual(slim.map((node) => [node.label, node.branchPreview, node.compressedEntryIds]), tree.map((node) => [node.label, node.branchPreview, node.compressedEntryIds]));
  const entries = [];
  const walk = (nodes) => nodes.forEach((node) => { entries.push([node.entry, node.children.length]); walk(node.children); });
  walk(slim);
  walk(tree);
  const half = entries.length / 2;
  assert.equal(entries.length, 66, "every node of both trees, depth first");
  const byId = Object.fromEntries(entries.slice(0, half).map(([entry]) => [entry.id, entry]));
  assert.deepEqual(byId.m0, { type: "message", id: "m0", parentId: "m-1", timestamp: stamp(1), message: { role: "user", content: "plain string" } });
  assert.deepEqual(byId.c1, { type: "compaction", id: "c1", parentId: null, timestamp: stamp(1) });
  assert.deepEqual(byId.l1, { type: "label", id: "l1", parentId: null, timestamp: stamp(1) });
  assert.deepEqual(byId.m1.message, { role: "user", content: "x".repeat(40) });
  assert.deepEqual(byId.m2.message, { role: "user", content: "x".repeat(41) });
  assert.deepEqual(byId.m3.message, { role: "user", content: `${"a".repeat(39)} ${"b".repeat(20)}` });
  assert.deepEqual(byId.m5.message, { role: "user", content: `${"a".repeat(59)} ` });
  assert.deepEqual(byId.m6.message, { role: "user", content: "a".repeat(60) });
  assert.deepEqual(byId.m8.message, { role: "user", content: "word ".repeat(12) });
  assert.deepEqual(byId.m9.message, { role: "assistant", content: "one two three tabs" });
  for (const [index, [entry]] of entries.slice(0, half).entries()) {
    const whole = entries[half + index][0];
    if (whole.message) {
      assert.deepEqual(entry, { type: "message", id: whole.id, parentId: whole.parentId, timestamp: whole.timestamp,
        message: { role: whole.message.role, content: collapsed(whole.message.content).slice(0, 60) } });
    } else {
      assert.deepEqual(Object.keys(entry), ["type", "id", "parentId", "timestamp"]);
    }
  }
});
