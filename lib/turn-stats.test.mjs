import assert from "node:assert/strict";
import test from "node:test";

const { summarizeTurnFolds, formatTurnDuration } = await import("./turn-stats.ts");
const { planTurnSegments } = await import("./chat-transcript-plan.ts");

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const assistant = (content, extra = {}) => ({ role: "assistant", provider: "p", model: "m", content, ...extra });
const usage = (input, output, cacheRead, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite, cost: zeroCost });
/** A usage record whose cost is `total`. */
const priced = (total, input = 10, output = 5) => ({ input, output, cacheRead: 0, cacheWrite: 0, cost: { ...zeroCost, total } });
const text = (text) => ({ type: "text", text });
const call = (id) => ({ type: "toolCall", toolCallId: id, toolName: "bash", input: { command: id } });
const result = (id, timestamp) => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text: "ok" }], timestamp });

const segmentsOf = (messages, start, end) => planTurnSegments(messages, { start, end, anchored: true });
/** The whole turn (its folds, when given, are the planned segments of the same range). */
const whole = (messages, start, end, withFolds = false) =>
  summarizeTurnFolds(messages, start, end, withFolds ? segmentsOf(messages, start, end) : []).whole;
const folds = (messages, start, end) => summarizeTurnFolds(messages, start, end, segmentsOf(messages, start, end)).folds;

test("sums usage across every assistant message in the turn", () => {
  const messages = [
    { role: "user", content: "go", timestamp: 1_000_000 },
    assistant([call("a")], { timestamp: 1_005_000, usage: usage(12_000, 3_000, 8_000) }),
    assistant([text("done")], { timestamp: 1_010_000, usage: usage(500, 200, 100, 50) }),
  ];
  const stats = whole(messages, 0, 3);
  assert.equal(stats.modelRequestCount, 2);
  assert.equal(stats.inputTokens, 12_500);
  assert.equal(stats.outputTokens, 3_200);
  assert.equal(stats.durationMs, 10_000);
});

test("ignores messages outside the turn range and messages without usage", () => {
  const messages = [
    assistant([text("earlier")], { timestamp: 900_000, usage: usage(999_000, 999_000, 999_000) }),
    { role: "user", content: "go", timestamp: 1_000_000 },
    assistant([call("a")], { timestamp: 1_005_000 }),
    assistant([text("done")], { timestamp: 1_010_000, usage: usage(100, 50, 25) }),
    assistant([text("later")], { timestamp: 2_000_000, usage: usage(777_000, 777_000, 777_000) }),
  ];
  const stats = whole(messages, 1, 4);
  assert.equal(stats.modelRequestCount, 1);
  assert.equal(stats.inputTokens, 100);
  assert.equal(stats.outputTokens, 50);
  assert.equal(stats.durationMs, 10_000);
});

test("returns nulls, not zeros, when the turn reports no usage", () => {
  const messages = [
    { role: "user", content: "go", timestamp: 1_000_000 },
    assistant([call("a")], { timestamp: 1_005_000 }),
    assistant([text("done")], { timestamp: 1_010_000 }),
  ];
  const stats = whole(messages, 0, 3);
  assert.equal(stats.modelRequestCount, 0);
  assert.equal(stats.inputTokens, null);
  assert.equal(stats.outputTokens, null);
  assert.equal(stats.durationMs, 10_000);
});

test("an all-zero usage record does not count as reported usage", () => {
  const messages = [
    { role: "user", content: "go", timestamp: 1_000_000 },
    assistant([text("done")], { timestamp: 1_010_000, usage: usage(0, 0, 0, 0) }),
  ];
  const stats = whole(messages, 0, 2);
  assert.equal(stats.modelRequestCount, 0);
  assert.equal(stats.inputTokens, null);
});

test("duration runs to the last timestamped message in the turn", () => {
  const messages = [
    { role: "user", content: "go", timestamp: 1_000_000 },
    assistant([call("a")], { timestamp: 1_005_000, usage: usage(10, 5, 0) }),
    result("a", 1_030_000),
  ];
  assert.equal(whole(messages, 0, 3).durationMs, 30_000);
});

test("duration is null without an anchor timestamp, or when the turn does not advance", () => {
  const noAnchorTs = [
    { role: "user", content: "go" },
    assistant([text("done")], { timestamp: 1_010_000, usage: usage(10, 5, 0) }),
  ];
  assert.equal(whole(noAnchorTs, 0, 2).durationMs, null);

  const noEndTs = [
    { role: "user", content: "go", timestamp: 1_000_000 },
    assistant([text("done")], { usage: usage(10, 5, 0) }),
  ];
  assert.equal(whole(noEndTs, 0, 2).durationMs, null);

  const backwards = [
    { role: "user", content: "go", timestamp: 1_010_000 },
    assistant([text("done")], { timestamp: 1_000_000, usage: usage(10, 5, 0) }),
  ];
  assert.equal(whole(backwards, 0, 2).durationMs, null);
});

test("an empty range returns nulls", () => {
  assert.deepEqual(whole([{ role: "user", content: "go" }], 0, 0), {
    durationMs: null,
    inputTokens: null,
    outputTokens: null,
    modelRequestCount: 0,
    cost: null,
  });
  assert.deepEqual(folds([{ role: "user", content: "go" }], 0, 0), []);
});

test("the cost sums usage.cost.total over the turn's assistant messages", () => {
  const messages = [
    { role: "user", content: "go", timestamp: 1_000_000 },
    assistant([call("a")], { timestamp: 1_005_000, usage: priced(0.12, 12_000, 3_000) }),
    assistant([text("done")], { timestamp: 1_010_000, usage: priced(0.3, 500, 200) }),
    assistant([text("later")], { timestamp: 2_000_000, usage: priced(99) }),
  ];
  assert.equal(whole(messages, 0, 3).cost, 0.42);
});

test("the cost is null, never $0.00, when a counted message reports none, a zero, or an unusable one", () => {
  const turn = (record) => [
    { role: "user", content: "go", timestamp: 1_000_000 },
    assistant([call("a")], { timestamp: 1_005_000, usage: record }),
    assistant([text("done")], { timestamp: 1_010_000, usage: record }),
  ];
  assert.equal(whole(turn(usage(10, 5, 0)), 0, 3).cost, null, "a zero total");
  assert.equal(whole(turn({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }), 0, 3).cost, null, "no cost field at all");
  assert.equal(whole(turn({ ...priced(0), cost: { total: NaN } }), 0, 3).cost, null);
  assert.equal(whole(turn({ ...priced(0), cost: { total: -1 } }), 0, 3).cost, null);
  assert.equal(whole(turn({ ...priced(0), cost: { total: "0.5" } }), 0, 3).cost, null);
  // One request without a price leaves the others counted.
  const mixed = [
    { role: "user", content: "go", timestamp: 1_000_000 },
    assistant([call("a")], { timestamp: 1_005_000, usage: priced(0.2) }),
    assistant([text("done")], { timestamp: 1_010_000, usage: usage(10, 5, 0) }),
  ];
  assert.equal(whole(mixed, 0, 3).cost, 0.2);
});

test("a sub-cent cost is kept as it is, for the shared formatter to show with its decimals", () => {
  const messages = [
    { role: "user", content: "go", timestamp: 1_000_000 },
    assistant([text("done")], { timestamp: 1_010_000, usage: priced(0.0042) }),
  ];
  assert.equal(whole(messages, 0, 2).cost, 0.0042);
});

// ---- folds ----------------------------------------------------------------------

// Two folds around a reply: each runs from the message before it to the tool
// result under its calls; the reply between them is the whole turn's alone.
const TWO_FOLDS = [
  { role: "user", content: "go", timestamp: 1_000_000 },
  assistant([call("a")], { timestamp: 1_005_000, usage: usage(12_000, 3_000, 8_000) }),
  result("a", 1_030_000),
  assistant([text("part 1")], { timestamp: 1_040_000, usage: usage(500, 200, 100) }),
  assistant([call("b")], { timestamp: 1_050_000, usage: usage(2_000, 700, 300) }),
  result("b", 1_200_000),
  assistant([text("done")], { timestamp: 1_260_000, usage: usage(800, 300, 400) }),
];

test("each fold shows its own duration, and the whole turn counts every message once", () => {
  const [first, second] = folds(TWO_FOLDS, 0, TWO_FOLDS.length);
  assert.equal(first, 30_000, "the first fold: the prompt to its tool result");
  assert.equal(second, 160_000, "the second fold: the reply before it to its tool result");

  const all = whole(TWO_FOLDS, 0, TWO_FOLDS.length, true);
  assert.equal(all.durationMs, 260_000);
  assert.deepEqual([all.inputTokens, all.outputTokens, all.modelRequestCount], [15_300, 4_200, 4]);
});

test("a message split between a fold and reply text is timed from where its work began", () => {
  const messages = [
    { role: "user", content: "go", timestamp: 1_000_000 },
    // Tool calls, then reply text: the fold ends where the text begins, at the message's own timestamp.
    assistant([call("a"), text("working")], { timestamp: 1_010_000, usage: usage(1_000, 100, 0) }),
    result("a", 1_060_000),
    // Reply text, then a tool call: the fold begins at the message's timestamp, after the text.
    assistant([text("more"), call("b")], { timestamp: 1_070_000, usage: usage(2_000, 200, 0) }),
    result("b", 1_080_000),
    assistant([text("done")], { timestamp: 1_090_000, usage: usage(8_000, 800, 0) }),
  ];
  assert.deepEqual(folds(messages, 0, messages.length), [10_000, 10_000]);
  const all = whole(messages, 0, messages.length, true);
  assert.deepEqual([all.inputTokens, all.modelRequestCount, all.durationMs], [11_000, 3, 90_000]);
});

test("a message split over two folds counts once in the turn", () => {
  const messages = [
    { role: "user", content: "go", timestamp: 1_000_000 },
    assistant([call("c"), text("and"), call("d")], { timestamp: 1_010_000, usage: usage(4_000, 400, 0) }),
    result("c", 1_030_000),
    result("d", 1_050_000),
  ];
  // The first fold: the prompt to the message. The second: the message to its last tool result.
  assert.deepEqual(folds(messages, 0, messages.length), [10_000, 40_000]);
  assert.equal(whole(messages, 0, messages.length, true).inputTokens, 4_000);
});

test("a fold without a timestamp before it omits its duration", () => {
  const messages = [
    { role: "user", content: "go" },
    assistant([call("a")], { usage: usage(12_000, 3_000, 8_000) }),
    assistant([text("part 1")], { timestamp: 1_040_000, usage: usage(500, 200, 100) }),
    assistant([call("b")], { timestamp: 1_050_000, usage: usage(2_000, 700, 300) }),
    result("b", 1_200_000),
  ];
  const [first, second] = folds(messages, 0, messages.length);
  assert.equal(first, null, "no timestamped message precedes the first fold");
  assert.equal(second, 160_000, "a later fold is timed from the reply before it");
  const all = whole(messages, 0, messages.length, true);
  assert.equal(all.durationMs, null, "the turn has no anchor timestamp either");
  assert.equal(all.inputTokens, 14_500);
});

test("omp's tool list note, written before the next prompt, does not lengthen the turn", () => {
  const messages = [
    { role: "user", content: "go", timestamp: 1_000_000 },
    assistant([call("a")], { timestamp: 1_002_000 }),
    result("a", 1_003_000),
    assistant([text("done")], { timestamp: 1_004_000 }),
    { role: "custom", customType: "tool-command-mount-notice", display: false, content: "changed", timestamp: 9_000_000 },
  ];
  assert.equal(whole(messages, 0, 5, true).durationMs, 4_000);
  assert.deepEqual(folds(messages, 0, 5), [3_000]);
});

test("a turn without folds reports none", () => {
  const messages = [
    { role: "user", content: "go", timestamp: 1_000_000 },
    assistant([text("done")], { timestamp: 1_010_000, usage: usage(10, 5, 0) }),
  ];
  assert.deepEqual(folds(messages, 0, 2), []);
});

test("formatTurnDuration keeps seconds precision below an hour", () => {
  assert.equal(formatTurnDuration(null), null);
  assert.equal(formatTurnDuration(undefined), null);
  assert.equal(formatTurnDuration(0), null);
  assert.equal(formatTurnDuration(999), null);
  assert.equal(formatTurnDuration(1_000), "1s");
  assert.equal(formatTurnDuration(45_000), "45s");
  assert.equal(formatTurnDuration(72_000), "1m 12s");
  assert.equal(formatTurnDuration(120_000), "2m");
  assert.equal(formatTurnDuration(3_599_000), "59m 59s");
  assert.equal(formatTurnDuration(3_600_000), "1h 0m");
  assert.equal(formatTurnDuration(3_720_000), "1h 2m");
});
