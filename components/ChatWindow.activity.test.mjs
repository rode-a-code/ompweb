import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test from "node:test";

const { renderActivityPieces } = await import("./ChatWindow-transcript-group-row.tsx");

const call = (id, name = "bash") => ({ type: "toolCall", toolCallId: id, toolName: name, input: { command: id } });
const assistant = (content) => ({ role: "assistant", provider: "p", model: "m", content });

test("folded activity keeps tool calls from separate messages as separate entries", () => {
  const thinking = { type: "thinking", thinking: "plan" };
  const messages = [
    { role: "user", content: "go" },
    assistant([call("a")]),
    assistant([thinking, call("b"), call("c")]),
    { role: "custom", customType: "developer", content: "notice", display: true },
    assistant([call("d")]),
  ];
  const pieces = [
    { index: 1, blocks: messages[1].content },
    { index: 2, blocks: messages[2].content },
    { index: 3 },
    { index: 4, blocks: messages[4].content },
  ];
  const calls = [];
  renderActivityPieces(messages, pieces, (idx, options) => { calls.push({ idx, options }); return null; });

  // One entry per piece, in order: nothing merged across messages, and the
  // parallel calls of message 2 stay together with their thinking block.
  assert.deepEqual(calls.map(({ idx }) => idx), [1, 2, 3, 4]);
  assert.deepEqual(
    calls.map(({ options }) => options.messageOverride?.content.map((b) => b.toolCallId ?? b.type)),
    [["a"], ["thinking", "b", "c"], undefined, ["d"]],
  );
  assert.deepEqual(calls[1].options.sourceBlockIndices, [0, 1, 2]);
  assert.equal(new Set(calls.map(({ idx, options }) => `${options.keyPrefix}-${idx}`)).size, calls.length);
});

test("a finished turn shows duration and token totals in the Process details summary", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { renderTranscriptGroupRow } = await import("./ChatWindow-transcript-group-row.tsx");
  const { planTranscriptRows } = await import("../lib/chat-transcript-plan.ts");
  const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const messages = [
    { role: "user", content: "go", timestamp: 1_000_000 },
    { ...assistant([call("a")]), timestamp: 1_005_000, usage: { input: 12_000, output: 3_000, cacheRead: 8_000, cacheWrite: 0, cost: zeroCost } },
    { ...assistant([{ type: "text", text: "done" }]), timestamp: 1_072_000, usage: { input: 500, output: 200, cacheRead: 100, cacheWrite: 0, cost: zeroCost } },
  ];
  const rows = planTranscriptRows(messages, {});
  const group = rows.find((row) => row.kind === "group");
  assert.ok(group, "a turn with tool activity must plan as a group row");
  const rendered = renderTranscriptGroupRow(group, {
    messages,
    renderMessage: (idx) => React.createElement("div", { key: `msg-${idx}` }, `msg-${idx}`),
    flat: false,
    messageRefs: { current: [] },
    visibleRefIndexByMessage: new Map(),
  });
  const html = renderToStaticMarkup(React.createElement(React.Fragment, null, ...rendered));
  // 72 s from the user message to the final reply, 13k in / 3.2k out /
  // 8.1k cached across both model requests in the turn.
  assert.match(html, /1m 12s/, `the folded row must show the turn duration, got: ${html.slice(0, 400)}`);
  assert.match(html, /13k in · 3\.2k out · 8\.1k cached|chatWindow\.turnTokens/, `the folded row must show the turn token totals, got: ${html.slice(0, 400)}`);
});

const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const toolResult = (id, timestamp) => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text: "ok" }], timestamp });

/** Two folds around a reply, then the final reply; every message timestamped and reported. */
function twoFoldTurn() {
  const at = (content, seconds, usage) => ({ ...assistant(content), timestamp: 1_000_000 + seconds * 1000, usage: { ...usage, cost: zeroUsage.cost } });
  const used = (input, output, cacheRead) => ({ input, output, cacheRead, cacheWrite: 0 });
  return [
    { role: "user", content: "go", timestamp: 1_000_000 },
    at([call("a")], 5, used(12_000, 3_000, 8_000)),
    toolResult("a", 1_030_000),
    at([{ type: "text", text: "part 1" }], 40, used(500, 200, 100)),
    at([call("b")], 50, used(2_000, 700, 300)),
    toolResult("b", 1_200_000),
    at([{ type: "text", text: "done" }], 260, used(800, 300, 400)),
  ];
}

/** What the group row asked `renderMessage` for, and the static markup of what it rendered. */
async function renderGroup(messages, { flat = false } = {}) {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { renderTranscriptGroupRow } = await import("./ChatWindow-transcript-group-row.tsx");
  const { planTranscriptRows } = await import("../lib/chat-transcript-plan.ts");
  const group = planTranscriptRows(messages, {}).find((row) => row.kind === "group");
  assert.ok(group, "a turn with tool activity must plan as a group row");
  const calls = [];
  const rendered = renderTranscriptGroupRow(group, {
    messages,
    renderMessage: (idx, options) => { calls.push({ idx, options }); return React.createElement("div", { key: `msg-${idx}` }, `msg-${idx}`); },
    flat,
    messageRefs: { current: [] },
    visibleRefIndexByMessage: new Map(),
  });
  return { calls, html: renderToStaticMarkup(React.createElement(React.Fragment, null, ...rendered)) };
}

test("with several folds, each shows its own duration and tokens and the turn's total follows once", async () => {
  const { html } = await renderGroup(twoFoldTurn());
  // 30 s from the prompt to the first fold's tool result, 2m 40s from the reply before the second fold to
  // its tool result; neither row repeats the other's part.
  const rows = html.match(/process-details-toggle[\s\S]*?<\/button>/g) ?? [];
  assert.equal(rows.length, 2, `two folded rows, got: ${html.slice(0, 300)}`);
  assert.match(rows[0], /30s · 12k in · 3k out · 8k cached/);
  assert.doesNotMatch(rows[0], /2m 40s|4m 20s/);
  assert.match(rows[1], /2m 40s · 2k in · 700 out · 300 cached/);
  assert.doesNotMatch(rows[1], /30s|4m 20s/);
  // The turn whole, once, as its own quiet line at the end: 4m 20s over all four model requests.
  assert.match(html, /turn-whole-stats">Whole turn: 4m 20s · 15k in · 4\.2k out · 8\.8k cached</);
  assert.equal(html.match(/Whole turn/g)?.length, 1, "the total is shown once");
  assert.ok(html.indexOf("turn-whole-stats") > html.lastIndexOf("process-details-toggle"), "after the last fold");
});

test("with a single fold, the fold carries the turn's totals and no whole-turn line", async () => {
  const { html } = await renderGroup([
    { role: "user", content: "go", timestamp: 1_000_000 },
    { ...assistant([call("a")]), timestamp: 1_005_000, usage: { input: 12_000, output: 3_000, cacheRead: 8_000, cacheWrite: 0, cost: zeroUsage.cost } },
    { ...assistant([call("b")]), timestamp: 1_010_000, usage: { input: 2_000, output: 700, cacheRead: 300, cacheWrite: 0, cost: zeroUsage.cost } },
    toolResult("a", 1_030_000),
    toolResult("b", 1_060_000),
    { ...assistant([{ type: "text", text: "done" }]), timestamp: 1_072_000, usage: { input: 500, output: 200, cacheRead: 100, cacheWrite: 0, cost: zeroUsage.cost } },
  ]);
  // Both tool calls fold together ahead of the final reply: one fold, the turn's own totals on it, as before.
  assert.doesNotMatch(html, /turn-whole-stats|Whole turn/);
  assert.match(html, /1m 12s · 15k in · 3\.9k out · 8\.4k cached/, "the whole turn's duration and tokens ride on the fold");
});

test("a fold omits a part it cannot know, as the whole turn does", async () => {
  const { html } = await renderGroup([
    { role: "user", content: "go" },
    { ...assistant([call("a")]), usage: { input: 12_000, output: 3_000, cacheRead: 8_000, cacheWrite: 0, cost: zeroUsage.cost } },
    { ...assistant([{ type: "text", text: "part 1" }]), timestamp: 1_040_000, usage: { input: 500, output: 200, cacheRead: 100, cacheWrite: 0, cost: zeroUsage.cost } },
    { ...assistant([call("b")]), timestamp: 1_050_000, usage: { input: 2_000, output: 700, cacheRead: 300, cacheWrite: 0, cost: zeroUsage.cost } },
    toolResult("b", 1_200_000),
  ]);
  const rows = html.match(/process-details-toggle[\s\S]*?<\/button>/g) ?? [];
  assert.equal(rows.length, 2);
  assert.match(rows[0], /12k in · 3k out · 8k cached/, "tokens without a duration");
  assert.doesNotMatch(rows[0], /\d+s ·|\dm/);
  assert.match(rows[1], /2m 40s · 2k in/, "the second fold is timed from the reply before it");
  // No anchor timestamp: the turn's duration is unknown; its tokens are not.
  assert.match(html, /turn-whole-stats">Whole turn: 15k in · 3\.9k out · 8\.4k cached</);
});

test("the model is named again only where it changes, and only the last reply keeps its action bar on show", async () => {
  const reply = (model, body) => ({ ...assistant([{ type: "text", text: body }]), model });
  const { calls } = await renderGroup([
    { role: "user", content: "go" },
    { ...assistant([call("a")]), model: "one" },
    reply("one", "first"),
    { ...assistant([call("b")]), model: "one" },
    reply("one", "second"),
    { ...assistant([call("c")]), model: "two" },
    reply("two", "last"),
  ]);
  const replies = calls.filter(({ options }) => options?.keyPrefix?.startsWith("text-"));
  assert.deepEqual(replies.map(({ options }) => options.messageOverride.content[0].text), ["first", "second", "last"]);
  assert.deepEqual(replies.map(({ options }) => options.hideModelLabel ?? false), [false, true, false], "first always, then only where the model differs from the previous reply");
  assert.deepEqual(replies.map(({ options }) => options.revealActions ?? false), [true, true, false], "the last reply's bar stays on show");
  // The user row and the folded activity ask for nothing of the kind.
  assert.equal(calls[0].idx, 0);
  assert.equal(calls[0].options, undefined);
  assert.equal(calls.find(({ options }) => options?.keyPrefix?.startsWith("activity-") && options.attachRef === false)?.hideModelLabel, undefined);
});

test("a running turn stays flat: every row as before, without the folded turns' reply rules", async () => {
  const { calls, html } = await renderGroup(twoFoldTurn(), { flat: true });
  assert.deepEqual(calls.map(({ idx }) => idx), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(calls.some(({ options }) => options !== undefined), false, "no overrides while the turn runs");
  assert.doesNotMatch(html, /process-details|turn-whole/);
});

test("a finished turn without timestamps or usage shows no stats in the summary", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { renderTranscriptGroupRow } = await import("./ChatWindow-transcript-group-row.tsx");
  const { planTranscriptRows } = await import("../lib/chat-transcript-plan.ts");
  const messages = [
    { role: "user", content: "go" },
    assistant([call("a")]),
    assistant([{ type: "text", text: "done" }]),
  ];
  const rows = planTranscriptRows(messages, {});
  const group = rows.find((row) => row.kind === "group");
  assert.ok(group, "a turn with tool activity must plan as a group row");
  const rendered = renderTranscriptGroupRow(group, {
    messages,
    renderMessage: (idx) => React.createElement("div", { key: `msg-${idx}` }, `msg-${idx}`),
    flat: false,
    messageRefs: { current: [] },
    visibleRefIndexByMessage: new Map(),
  });
  const html = renderToStaticMarkup(React.createElement(React.Fragment, null, ...rendered));
  // Missing data renders as nothing, never as zero.
  assert.doesNotMatch(html, /chatWindow\.turnTokens/);
  assert.doesNotMatch(html, /\d+(\.\d+)?k in/);
  assert.match(html, /Completed \d+ steps?|chatWindow\.completedSteps/);
});

test("a finished turn folds its activity into one Completed N steps row", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { renderTranscriptGroupRow } = await import("./ChatWindow-transcript-group-row.tsx");
  const { planTranscriptRows } = await import("../lib/chat-transcript-plan.ts");
  const messages = [
    { role: "user", content: "go" },
    assistant([call("a")]),
    assistant([{ type: "text", text: "done" }]),
  ];
  const rows = planTranscriptRows(messages, {});
  const group = rows.find((row) => row.kind === "group");
  assert.ok(group, "a turn with tool activity must plan as a group row");
  const rendered = renderTranscriptGroupRow(group, {
    messages,
    renderMessage: (idx) => React.createElement("div", { key: `msg-${idx}` }, `msg-${idx}`),
    flat: false,
    messageRefs: { current: [] },
    visibleRefIndexByMessage: new Map(),
  });
  const html = renderToStaticMarkup(React.createElement(React.Fragment, null, ...rendered));
  // The final reply stays visible; the activity folds to one summary row.
  assert.match(html, /msg-2/, "the final reply must stay expanded");
  assert.match(html, /Completed \d+ steps?|chatWindow\.completedSteps/, `the folded row must read as completed steps, got: ${html.slice(0, 300)}`);
  assert.match(html, /tool calls?|chatWindow\.toolCallCount/, "the folded row must count tool calls");
});
