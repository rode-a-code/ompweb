import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const { createTranscriptParser, sumSessionUsage } = await import("./session-usage.ts");

const STARTED = Date.parse("2026-01-01T00:00:00.000Z");
const at = (offset) => new Date(STARTED + offset).toISOString();
const header = (id, start = 0) => ({ type: "session", id, cwd: "/work", timestamp: at(start) });
const request = (id, offset, input, cost = 0.5, content = [{ type: "text", text: "ok" }]) => ({
  type: "message",
  id,
  timestamp: at(offset),
  message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5", content, usage: { input, output: 10, cost: { total: cost } } },
});
const user = (id, offset) => ({ type: "message", id, timestamp: at(offset), message: { role: "user", content: "hi", timestamp: STARTED + offset } });
const toolResult = (id, offset) => ({ type: "message", id, timestamp: at(offset), message: { role: "toolResult", toolName: "read", content: [] } });
const modelUsage = (id, offset, input, cost = 0.25, purpose = "title") => ({
  type: "model_usage", id, timestamp: at(offset), purpose, provider: "anthropic", model: "claude-haiku-5-5",
  usage: { input, output: 5, cost: { total: cost } },
});
const taskResult = (id, offset, results) => ({ type: "message", id, timestamp: at(offset), message: { role: "toolResult", toolName: "task", content: [], details: { results } } });
const serialize = (entries) => entries.map((entry) => JSON.stringify(entry)).join("\n");

/** A session `sess.jsonl` in a temp project folder, with its artifacts directory beside it. */
async function withSession(run) {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-session-usage-"));
  const project = join(dir, "project");
  const sessionFile = join(project, "2026_sess.jsonl");
  mkdirSync(project, { recursive: true });
  try {
    await run({ sessionFile, artifacts: sessionFile.slice(0, -".jsonl".length) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function write(file, entries, { terminated = true } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, serialize(entries) + (terminated ? "\n" : ""));
}

function append(file, ...entries) {
  appendFileSync(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
}

/** The numbers a panel shows; the cost rounded to what floating point sums of cents cannot blur. */
const counted = ({ input, output, total, cost }) => ({ input, output, total, cost: Math.round(cost * 1e6) / 1e6 });

/** `sumSessionUsage` over `sessionFile` with a parser that notes every line it is fed, per transcript. */
function observed(sessionFile) {
  const create = createTranscriptParser(sessionFile);
  const fed = new Map();
  const options = {
    createParser: (transcript, mtimeMs, sink) => {
      const parser = create(transcript, mtimeMs, sink);
      const lines = [];
      fed.set(transcript, lines);
      return {
        get sessionTimestamp() { return parser.sessionTimestamp; },
        line(raw) { lines.push(raw); return parser.line(raw); },
      };
    },
  };
  /** Ids of the entries fed for `transcript` by the latest read. */
  const fedIds = (transcript) => (fed.get(transcript) ?? []).map((raw) => { try { return JSON.parse(raw).id ?? "(header)"; } catch { return "(torn)"; } });
  const read = () => {
    for (const lines of fed.values()) lines.length = 0;
    return sumSessionUsage(sessionFile, options);
  };
  return { read, fedIds };
}

test("totals span a compaction, count each helper transcript and model_usage entry, and leave local/ alone", () => withSession(async ({ sessionFile, artifacts }) => {
  write(sessionFile, [
    header("sess"),
    user("u1", 1000),
    request("a1", 2000, 100, 0.5, [{ type: "toolCall", id: "c1", name: "read" }, { type: "toolCall", id: "c2", name: "bash" }]),
    toolResult("t1", 3000),
    { type: "compaction", id: "c3", parentId: "t1", timestamp: at(4000), summary: "the earlier turns" },
    request("a2", 5000, 200),
    modelUsage("mu1", 6000, 50, 0.25, "compaction:remote"),
  ]);
  write(join(artifacts, "Sub.jsonl"), [header("sub", 2500), request("s1", 2600, 400)]);
  write(join(artifacts, "Sub", "Sub.Child.jsonl"), [header("child", 2650), request("n1", 2700, 30)]);
  write(join(artifacts, "__advisor.jsonl"), [request("v1", 2800, 25)]);
  write(join(artifacts, "local", "notes.jsonl"), [request("l1", 2900, 9999)]);

  const usage = await sumSessionUsage(sessionFile);
  assert.deepEqual(usage.messages, { user: 1, assistant: 2, toolCalls: 2, toolResults: 1, total: 4 });
  assert.deepEqual(counted(usage.total), { input: 100 + 200 + 50 + 400 + 30 + 25, output: 10 + 10 + 5 + 30, total: 805 + 55, cost: 0.5 + 0.5 + 0.25 + 1.5 });
  assert.deepEqual(counted(usage.artifacts), { input: 455, output: 30, total: 485, cost: 1.5 });
  assert.deepEqual(counted(usage.inherited), { input: 0, output: 0, total: 0, cost: 0 });
  assert.deepEqual([usage.files, usage.complete], [4, true]);
}));

test("a fork's copied usage is inherited spend in the main file, and a clone's copy in an artifact file is skipped", () => withSession(async ({ sessionFile, artifacts }) => {
  // The file started at 10 s; everything timestamped before it came from the session it was forked from.
  write(sessionFile, [
    header("fork", 10_000),
    request("old1", 1000, 100, 1),
    modelUsage("old2", 2000, 10, 0.1),
    request("new1", 20_000, 50, 0.5),
  ]);
  // `/tan` copies the parent's history into a clone in the artifacts directory.
  write(join(artifacts, "Tan-1.jsonl"), [header("tan", 30_000), request("copy", 1000, 1000, 5), request("own", 31_000, 7, 0.07)]);

  const usage = await sumSessionUsage(sessionFile);
  assert.deepEqual(counted(usage.inherited), { input: 110, output: 15, total: 125, cost: 1.1 });
  assert.deepEqual(counted(usage.artifacts), { input: 7, output: 10, total: 17, cost: 0.07 });
  assert.deepEqual(counted(usage.total), { input: 167, output: 35, total: 202, cost: 1.67 });
  assert.deepEqual(usage.messages, { user: 0, assistant: 2, toolCalls: 0, toolResults: 0, total: 2 });
}));

test("an appended transcript is read for what was appended only", () => withSession(async ({ sessionFile, artifacts }) => {
  write(sessionFile, [header("sess"), request("r1", 1000, 100, 1), user("u1", 1500)]);
  const subagent = join(artifacts, "Sub.jsonl");
  write(subagent, [header("sub", 900), request("s1", 1000, 200, 2)]);
  const { read, fedIds } = observed(sessionFile);

  const first = await read();
  assert.deepEqual([counted(first.total), fedIds(sessionFile), fedIds(subagent)], [
    { input: 300, output: 20, total: 320, cost: 3 }, ["sess", "r1", "u1"], ["sub", "s1"],
  ]);
  assert.equal(first.complete, true);

  append(sessionFile, request("r2", 2000, 50, 0.5), user("u2", 2500));
  append(subagent, request("s2", 2100, 25, 0.25));
  const second = await read();
  assert.deepEqual([counted(second.total), counted(second.artifacts)], [
    { input: 375, output: 40, total: 415, cost: 3.75 }, { input: 225, output: 20, total: 245, cost: 2.25 },
  ]);
  assert.deepEqual([fedIds(sessionFile), fedIds(subagent)], [["r2", "u2"], ["s2"]]);
  assert.deepEqual(second.messages, { user: 2, assistant: 2, toolCalls: 0, toolResults: 0, total: 4 });
}));

test("a rewritten transcript is read again from its start, also when it grew", () => withSession(async ({ sessionFile, artifacts }) => {
  write(sessionFile, [header("sess"), request("r1", 1000, 100, 1)]);
  write(join(artifacts, "Sub.jsonl"), [header("sub"), request("s1", 1000, 200, 2)]);
  const { read, fedIds } = observed(sessionFile);
  assert.deepEqual(counted((await read()).total), { input: 300, output: 20, total: 320, cost: 3 });

  // Longer than before, but r1 is gone: an edit that rewrote the file.
  write(sessionFile, [header("sess"), request("r3", 3000, 500, 5), { type: "custom", customType: "note", id: "pad", timestamp: at(4000), data: { text: "y".repeat(4000) } }]);
  const usage = await read();
  assert.deepEqual([counted(usage.total), fedIds(sessionFile)], [{ input: 700, output: 20, total: 720, cost: 7 }, ["sess", "r3", "pad"]]);
  // A transcript replaced by a shorter one starts over as well.
  write(sessionFile, [header("sess"), request("r4", 5000, 40, 0.4)]);
  assert.deepEqual(counted((await read()).total), { input: 240, output: 20, total: 260, cost: 2.4 });
}));

test("a task summary counts only while the subagent's own transcript does not hold that usage", () => withSession(async ({ sessionFile, artifacts }) => {
  const summary = { id: "Sub", resolvedModel: "anthropic/claude-sonnet-5", usage: { input: 300, output: 0, cost: { total: 0.3 } } };
  const vanished = { id: "Gone1", resolvedModel: "anthropic/claude-sonnet-4-5", usage: { input: 40, output: 0, cost: { total: 0.04 } } };
  const subagent = join(artifacts, "Sub.jsonl");
  write(sessionFile, [header("sess"), taskResult("r1", 5000, [summary, vanished])]);
  write(subagent, [header("sub", 4000), request("s1", 4500, 300, 0.3)]);
  const totals = (usage) => [counted(usage.total), counted(usage.artifacts)];

  // The transcript counts the subagent in full; the summary of the subagent without one is all there is.
  assert.deepEqual(totals(await sumSessionUsage(sessionFile)), [
    { input: 340, output: 10, total: 350, cost: 0.34 }, { input: 300, output: 10, total: 310, cost: 0.3 },
  ]);
  rmSync(subagent);
  assert.deepEqual(totals(await sumSessionUsage(sessionFile)), [
    { input: 340, output: 0, total: 340, cost: 0.34 }, { input: 0, output: 0, total: 0, cost: 0 },
  ]);
  // A later subagent that reuses the id has no usage from before the summary: the summary stays counted.
  write(subagent, [header("sub-2", 9000), request("s2", 9500, 50, 0.05)]);
  assert.deepEqual(totals(await sumSessionUsage(sessionFile)), [
    { input: 390, output: 10, total: 400, cost: 0.39 }, { input: 50, output: 10, total: 60, cost: 0.05 },
  ]);
}));

test("a read that meets its budget answers what it read with complete: false, and the next one reads on", () => withSession(async ({ sessionFile }) => {
  const big = (id, offset, input) => request(id, offset, input, 0.5, [{ type: "text", text: "x".repeat(1_500_000) }]);
  const first = request("e0", 1000, 10);
  write(sessionFile, [header("sess"), first, big("e1", 2000, 100), big("e2", 3000, 200), big("e3", 4000, 400)]);

  const partial = await sumSessionUsage(sessionFile, { budgetBytes: 1_600_000 });
  assert.equal(partial.complete, false);
  // The first entry and at least one 1.5 MB one are in; the rest waits.
  assert.ok(partial.total.input >= 110 && partial.total.input < 710, `${partial.total.input} of 710 input tokens read`);
  const rest = await sumSessionUsage(sessionFile);
  assert.deepEqual([counted(rest.total), rest.complete], [{ input: 710, output: 40, total: 750, cost: 2 }, true]);
  assert.deepEqual(rest.messages, { user: 0, assistant: 4, toolCalls: 0, toolResults: 0, total: 4 });
}));

test("a transcript that does not end with a newline counts its last entry once", () => withSession(async ({ sessionFile }) => {
  write(sessionFile, [header("sess"), request("r1", 1000, 100, 1), request("r2", 2000, 20, 0.2)], { terminated: false });
  const countedCost = async () => counted((await sumSessionUsage(sessionFile)).total);
  assert.deepEqual(await countedCost(), { input: 120, output: 20, total: 140, cost: 1.2 });
  assert.deepEqual(await countedCost(), { input: 120, output: 20, total: 140, cost: 1.2 }, "not once more on an unchanged file");
  // omp appends after terminating that line.
  appendFileSync(sessionFile, "\n");
  appendFileSync(sessionFile, `${JSON.stringify(request("r3", 3000, 5, 0.05))}\n`);
  assert.deepEqual(await countedCost(), { input: 125, output: 30, total: 155, cost: 1.25 });
}));
