import assert from "node:assert/strict";
import test from "node:test";

const { splitTurns, planTurnSegments, planTurnFold, planTranscriptRows, planMessageReveal, assignTurnKeys, turnMessageKeys, isUnfinishedTurn, looksLikeRunningTurn, collectToolResults, sanitizePassiveToolContext } = await import("./chat-transcript-plan.ts");

function user(id, content = `u-${id}`) {
  return { role: "user", content };
}
function assistant(id, blocks, text) {
  const content = blocks ?? [{ type: "text", text: text ?? `a-${id}` }];
  return { role: "assistant", provider: "t", model: "m", content };
}
function toolCall(id, toolName = "bash") {
  return { type: "toolCall", toolCallId: id, toolName, input: {} };
}
function toolResult(toolCallId) {
  return { role: "toolResult", toolCallId, content: [{ type: "text", text: "ok" }] };
}
function compaction() {
  return { role: "custom", customType: "compaction", display: true, content: "sum" };
}

const planned = (messages, options) => splitTurns(messages).map((turn) => ({ ...turn, segments: planTurnSegments(messages, turn, options) }));

/** Summarize segments as [kind, detail] pairs: text → its text, activity → piece message indices. */
function shape(turn) {
  return turn.segments.map((segment) => {
    if (!segment) return null;
    if (segment.kind === "text") return ["text", segment.blocks.map((block) => block.text).join("|")];
    if (segment.kind === "activity") return ["activity", segment.pieces.map((piece) => piece.index)];
    return [segment.kind, segment.index];
  });
}

test("a plain Q/A pair is one turn with nothing to fold", () => {
  const messages = [user("u1"), assistant("a1")];
  const [turn] = planned(messages);
  assert.deepEqual(shape(turn), [["text", "a-a1"]]);
  assert.equal(planTurnFold(messages, turn.segments).foldable, false);
});

test("an answer that ended the turn stays visible when a reminder resumes the agent", () => {
  // Session 01a0d187: the agent yields a reply carrying drafts, a todo
  // reminder restarts it, it updates todos, then closes with a short message
  // pointing back at the drafts. The drafts must not fold behind the closer.
  const messages = [
    user("u1"),
    assistant("a1", [{ type: "thinking", thinking: "plan" }, toolCall("tc1")]),
    toolResult("tc1"),
    assistant("a2", [{ type: "thinking", thinking: "report" }, { type: "text", text: "Drafted replies: 1, 2, 3" }]),
    { role: "developer", content: [{ type: "text", text: "<system-reminder>You stopped with 7 incomplete todo item(s)</system-reminder>" }] },
    assistant("a3", [toolCall("tc2", "todo"), toolCall("tc3", "todo")]),
    toolResult("tc2"),
    toolResult("tc3"),
    assistant("a4", undefined, "I need your decision on the drafts above."),
  ];
  const turns = planned(messages);
  assert.equal(turns.length, 1);
  assert.deepEqual(shape(turns[0]), [
    ["activity", [1, 3]],
    ["text", "Drafted replies: 1, 2, 3"],
    ["activity", [4, 5]],
    ["text", "I need your decision on the drafts above."],
  ]);
  // A step is a tool call; a piece without one (a reminder, thinking alone) still counts.
  assert.deepEqual(turns[0].segments.filter((s) => s.kind === "activity").map((s) => s.stepCount), [2, 3]);
});

test("text before a tool call stays visible and splits the activity around it", () => {
  const messages = [
    user("u1"),
    assistant("a1", [{ type: "text", text: "Checking the repo." }, toolCall("tc1"), toolCall("tc2")]),
    toolResult("tc1"),
    toolResult("tc2"),
    assistant("a2", [toolCall("tc3")]),
    toolResult("tc3"),
    assistant("a2", undefined, "Done."),
  ];
  const [turn] = planned(messages);
  assert.deepEqual(shape(turn), [
    ["text", "Checking the repo."],
    ["activity", [1, 4]],
    ["text", "Done."],
  ]);
  assert.equal(turn.segments[1].stepCount, 3);
  // Only text that ends its message carries usage/error.
  assert.deepEqual(turn.segments.filter((s) => s.kind === "text").map((s) => s.last), [false, true]);
});

test("a provider error stays visible when its message ended in activity", () => {
  const messages = [
    user("u1"),
    assistant("a1", [{ type: "text", text: "Looking." }, toolCall("tc1")]),
    toolResult("tc1"),
    { ...assistant("a2", [{ type: "thinking", thinking: "retry" }]), stopReason: "error", errorMessage: "overloaded" },
  ];
  const [turn] = planned(messages);
  assert.deepEqual(shape(turn), [["text", "Looking."], ["activity", [1, 3]], ["text", ""]]);
  assert.equal(turn.segments[2].last, true);
  // Closed, the turn keeps the error and, as it ends in activity, its last text.
  const fold = planTurnFold(messages, turn.segments);
  assert.deepEqual(shape({ segments: fold.closed }), [["text", "Looking."], null, ["text", ""]]);
  assert.equal(fold.comments, 0);
});

test("a finished turn closes to its final reply and counts the comments and steps it hides", () => {
  const messages = [
    user("u1"),
    assistant("a1", [{ type: "text", text: "First comment." }, toolCall("tc1")]),
    toolResult("tc1"),
    assistant("a2", [{ type: "text", text: "Second comment." }, toolCall("tc2"), toolCall("tc3")]),
    toolResult("tc2"),
    toolResult("tc3"),
    assistant("a3", undefined, "Final reply."),
  ];
  const [turn] = planned(messages);
  const fold = planTurnFold(messages, turn.segments);
  assert.deepEqual(shape({ segments: fold.closed }), [null, null, null, null, ["text", "Final reply."]]);
  assert.equal(fold.foldable, true);
  assert.equal(fold.comments, 2);
  assert.equal(fold.steps, 3);
});

// What a jump to a message still needs; `over` is the state of the turn it is in.
const reveal = (messages, index, over) => planMessageReveal(messages, planned(messages)[0].segments, index, { live: false, open: false, opened: false, flat: false, rowOpen: () => false, ...over });

test("a jump opens what hides its target in a finished turn: the closed turn first, then the activity row", () => {
  const messages = [
    user("u1"),
    assistant("a1", [{ type: "text", text: "First comment." }, toolCall("tc1")]),
    toolResult("tc1"),
    assistant("a2", undefined, "Final reply."),
  ];
  // Closed: the first comment is hidden, the final reply is not.
  assert.deepEqual(reveal(messages, 1, {}), { kind: "turn" });
  assert.deepEqual(reveal(messages, 3, {}), { kind: "shown" });
  // Opened by the reader: the comment shows, and a tool result is no row of its own.
  const opened = { open: true, opened: true };
  assert.deepEqual(reveal(messages, 1, opened), { kind: "shown" });
  assert.deepEqual(reveal(messages, 2, opened), { kind: "shown" }, "a tool result has no row of its own");
  assert.deepEqual(reveal(messages, 3, opened), { kind: "shown" });
  // A turn of steps and no comment, opened by hand, shows its one run of steps as it is.
  const steps = [user("u1"), assistant("a1", [toolCall("tc1")]), toolResult("tc1"), assistant("a2", undefined, "done")];
  assert.deepEqual(reveal(steps, 1, {}), { kind: "turn" });
  assert.deepEqual(reveal(steps, 1, { open: true, opened: true }), { kind: "shown" });
  // Open by the preference only: the steps stay in their row until it is opened.
  assert.deepEqual(reveal(steps, 1, { open: true }), { kind: "row", segment: 0 });
  assert.deepEqual(planMessageReveal(steps, planned(steps)[0].segments, 1, { live: false, open: true, opened: false, flat: false, rowOpen: () => true }), { kind: "shown" });
});

test("a jump into a closed running turn opens it first, then the row of the step it lands on", () => {
  const messages = [
    user("u1"),
    assistant("a1", [{ type: "text", text: "First comment." }, toolCall("tc1")]),
    toolResult("tc1"),
    assistant("a2", [{ type: "text", text: "Second comment." }, toolCall("tc2")]),
    toolResult("tc2"),
    assistant("a3", [toolCall("tc3")]),
  ];
  const segments = planned(messages)[0].segments;
  const state = (over) => ({ live: true, open: false, opened: false, flat: false, rowOpen: () => false, ...over });
  const plan = (index, over) => planMessageReveal(messages, segments, index, state(over));
  // Closed: only the newest text is on screen; an earlier comment and the steps are not.
  assert.deepEqual(plan(3, {}), { kind: "shown" }, "the second comment is the newest text");
  assert.deepEqual(plan(1, {}), { kind: "turn" }, "the first comment is hidden");
  assert.deepEqual(plan(5, {}), { kind: "turn" }, "the running step is hidden");
  assert.deepEqual(plan(4, {}), { kind: "shown" }, "a tool result has no row of its own");
  // Opened from the status row: the comments show, a step still waits in its row, which then opens.
  assert.deepEqual(plan(1, { open: true, opened: true }), { kind: "shown" });
  assert.deepEqual(plan(5, { open: true, opened: true }), { kind: "row", segment: 3 }, "the run of steps after the second comment");
  assert.deepEqual(plan(5, { open: true, opened: true, rowOpen: () => true }), { kind: "shown" });
  // A running turn shown flat (tool calls as full cards) has no rows to open, unless it is closed.
  assert.deepEqual(plan(5, { open: true, flat: true }), { kind: "shown" });
  assert.deepEqual(plan(5, { open: false, flat: true }), { kind: "turn" });
});

test("shown images and !command output stay outside the fold and do not end the final reply", () => {
  const show = { type: "toolCall", toolCallId: "img", toolName: "show_image", input: { path: "a.png" } };
  const messages = [
    user("u1"),
    assistant("a1", [toolCall("tc1"), show]),
    toolResult("tc1"),
    toolResult("img"),
    assistant("a2", undefined, "Here it is."),
    { role: "bashExecution", command: "ls", output: "a.png" },
  ];
  const [turn] = planned(messages);
  assert.deepEqual(shape(turn), [["activity", [1]], ["image", 1], ["text", "Here it is."], ["bash", 5]]);
  assert.deepEqual(shape({ segments: planTurnFold(messages, turn.segments).closed }), [null, ["image", 1], ["text", "Here it is."], ["bash", 5]]);
});

test("hidden thinking leaves nothing to fold", () => {
  const messages = [user("u1"), assistant("a1", [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Answer" }])];
  const [shown] = planned(messages);
  assert.deepEqual(shape(shown), [["activity", [1]], ["text", "Answer"]]);
  const [hidden] = planned(messages, { hideThinking: true });
  assert.equal(planTurnFold(messages, hidden.segments).foldable, false);
});

test("showThinking keeps thinking out of the fold, so an expanded block is not hidden on commit", () => {
  const messages = [
    user("u1"),
    assistant("a1", [{ type: "thinking", thinking: "plan" }, toolCall("tc1")]),
    toolResult("tc1"),
    assistant("a2", [{ type: "thinking", thinking: "report" }, { type: "text", text: "Done" }]),
  ];
  const [turn] = planned(messages, { showThinking: true });
  const kinds = turn.segments.map((segment) => segment.kind === "text" ? ["text", segment.index, segment.blocks.map((block) => block.type)] : ["activity", segment.pieces.map((piece) => piece.blocks?.map((block) => block.type))]);
  // Thinking leads its message as visible content; only the tool call folds.
  assert.deepEqual(kinds, [
    ["text", 1, ["thinking"]],
    ["activity", [["toolCall"]]],
    ["text", 3, ["thinking", "text"]],
  ]);
  // The pinned thinking stays when the turn closes.
  assert.deepEqual(planTurnFold(messages, turn.segments).closed.map((segment) => segment?.kind ?? null), ["text", null, "text"]);
});

test("showToolCalls keeps tool call rows out of the fold, pinned while the comment around them closes", () => {
  const messages = [
    user("u1"),
    assistant("a1", [{ type: "text", text: "Reading." }, toolCall("tc1")]),
    toolResult("tc1"),
    assistant("a2", [{ type: "thinking", thinking: "plan" }]),
    assistant("a3", [{ type: "text", text: "Done" }]),
  ];
  const [turn] = planned(messages, { showToolCalls: true });
  const fold = planTurnFold(messages, turn.segments);
  assert.deepEqual(fold.closed.map((segment) => segment && segment.blocks.map((block) => block.type)), [["toolCall"], null, ["text"]]);
  assert.equal(fold.comments, 1);
});

test("a turn starts at a custom message that resumes the agent after a finished reply", () => {
  const goal = (text) => ({ role: "custom", customType: "goal-continuation", display: false, content: text });
  const messages = [
    user("u1"),
    assistant("a1", undefined, "First goal turn done."),
    goal("continue"),
    assistant("a2", [toolCall("tc1")]),
    toolResult("tc1"),
    goal("advisor note"),
    assistant("a3", undefined, "Second done."),
  ];
  assert.deepEqual(splitTurns(messages).map(({ start, end, anchored }) => [start, end, anchored]), [[0, 2, true], [2, 7, false]]);
});

test("messages before the first prompt are a prelude shown row by row", () => {
  const messages = [{ role: "custom", customType: "note", content: "n" }, assistant("a0"), user("u1"), assistant("a1", [toolCall("tc1")]), toolResult("tc1")];
  const turns = splitTurns(messages);
  assert.deepEqual(planTranscriptRows(messages, turns).map(({ turn, start, end }) => [turn, start, end]), [[0, 0, 1], [0, 1, 2], [1, 2, 5]]);
});

test("neverFold plans a row per message, so the render window counts each one", () => {
  const messages = [
    user("u1"),
    assistant("a1", [{ type: "thinking", thinking: "plan" }, toolCall("tc1")]),
    toolResult("tc1"),
    assistant("a2", [{ type: "text", text: "Done" }]),
  ];
  assert.deepEqual(planTranscriptRows(messages, splitTurns(messages), true).map((row) => row.start), [0, 1, 3]);
});

test("mount notices, which never render, do not open an empty fold", () => {
  for (const customType of ["xdev-mount-notice", "tool-command-mount-notice"]) {
    const mount = { role: "custom", customType, display: false, content: "mounted" };
    assert.deepEqual(shape(planned([user("u1"), mount, assistant("a1")])[0]), [["text", "a-a1"]]);
    // Between a finished reply and the next prompt it must not form a turn of its own.
    assert.equal(planned([user("u1"), assistant("a1", undefined, "Done."), mount, user("u2")]).length, 2);
  }
});

test("a turn is unfinished until its last assistant message is a reply without tool calls", () => {
  const unfinished = (messages) => isUnfinishedTurn(messages, splitTurns(messages).at(-1));
  assert.equal(unfinished([user("u1")]), true);
  assert.equal(unfinished([user("u1"), assistant("a1", [{ type: "text", text: "On it." }, toolCall("tc1")]), toolResult("tc1")]), true);
  assert.equal(unfinished([user("u1"), assistant("a1", undefined, "Done.")]), false);
  assert.equal(unfinished([user("u1"), { ...assistant("a1", [toolCall("tc1")]), stopReason: "aborted", errorMessage: "Request aborted" }]), true);
});

test("message keys survive the save: the live and saved copies of a reply share one", () => {
  const live = { ...assistant("a1"), timestamp: 5 };
  const custom = (timestamp) => ({ role: "custom", customType: "note", content: "x", timestamp });
  assert.deepEqual(turnMessageKeys([user("u1"), live, custom(1)], 0, 3), turnMessageKeys([user("u1"), { ...live, usage: {} }, custom(9)], 0, 3));
});

test("a turn keeps its key when the saved prompt replaces the one this tab showed", () => {
  let minted = 0;
  const mint = () => `t${++minted}`;
  const sent = [user("u1", "go"), assistant("a1", undefined, "ok"), { ...user("u2", "again"), timestamp: 100 }];
  const first = assignTurnKeys([], splitTurns(sent), sent, ["e1", "e2", ""], mint);
  assert.deepEqual(first.map((entry) => entry.key), ["e1", "t1"]);
  // Saved: the entry id arrives and omp's own timestamp replaces the browser's.
  const saved = [sent[0], sent[1], { ...user("u2", "again"), timestamp: 103 }];
  assert.deepEqual(assignTurnKeys(first, splitTurns(saved), saved, ["e1", "e2", "e3"], mint).map((entry) => entry.key), ["e1", "t1"]);
});

test("#136 a tail awaiting a tool result counts as a live foreign run", () => {
  // omp-web gets no SSE frames for a run owned by another `omp` process, so the
  // transcript tail is the only signal that a turn is still in flight.
  assert.equal(looksLikeRunningTurn([user("u1"), assistant("a1", [toolCall("tc1")])]), true);
  assert.equal(looksLikeRunningTurn([user("u1"), assistant("a1", [toolCall("tc1")]), toolResult("tc1")]), true);
  assert.equal(looksLikeRunningTurn([]), false);
});

test("#136 a completed or never-started turn is not a live foreign run", () => {
  assert.equal(looksLikeRunningTurn([user("u1")]), false, "the user just typed");
  assert.equal(looksLikeRunningTurn([user("u1"), assistant("a2", undefined, "Done.")]), false);
  // Text anywhere after the last tool call closed the turn.
  assert.equal(
    looksLikeRunningTurn([user("u1"), assistant("a1", [toolCall("tc1"), { type: "text", text: "Working on it" }])]),
    false,
  );
  // A turn closed by an error or a cancel is finished, not pending.
  assert.equal(
    looksLikeRunningTurn([user("u1"), { ...assistant("a2", [toolCall("tc2")]), stopReason: "error", errorMessage: "provider failed" }]),
    false,
  );
  assert.equal(
    looksLikeRunningTurn([user("u1"), { ...assistant("a2", [toolCall("tc2")]), stopReason: "aborted" }]),
    false,
  );
});

test("compaction summaries anchor turns, and consecutive turns stay separate rows", () => {
  const messages = [
    user("u1"),
    assistant("a1", [toolCall("tc1")]),
    toolResult("tc1"),
    assistant("a2"),
    compaction(),
    assistant("a3", [toolCall("tc2")]),
    toolResult("tc2"),
    assistant("a4"),
  ];
  assert.deepEqual(
    splitTurns(messages).map((r) => ({ start: r.start, end: r.end })),
    [
      { start: 0, end: 4 },
      { start: 4, end: 8 },
    ],
  );
});

function passive(text) {
  return { role: "custom", customType: "passive-tool-context", display: false, content: [{ type: "text", text }] };
}

test("passive context attaches to the last tool call of the batch it follows, not as a row", () => {
  const messages = [
    user("u1"),
    assistant("a1", [toolCall("tc1"), toolCall("tc2")]),
    toolResult("tc1"),
    toolResult("tc2"),
    passive("Use both results before continuing."),
    assistant("a2", undefined, "Done."),
  ];
  const results = collectToolResults(messages);
  assert.equal(results.get("tc2").passiveContext, "Use both results before continuing.");
  assert.equal(results.get("tc1").passiveContext, undefined);
  assert.equal(results.get("tc2").content, messages[3].content, "the result itself is unchanged");
  assert.equal(messages[3].passiveContext, undefined, "the committed message is not mutated");
  assert.equal(collectToolResults(messages).get("tc2"), results.get("tc2"), "stable identity across recomputes");
  // The context message is neither a fold piece nor a standalone row.
  assert.deepEqual(shape(planned(messages)[0]), [["activity", [1]], ["text", "Done."]]);
  // Mid-run, trailing context does not make the turn look finished.
  assert.equal(looksLikeRunningTurn(messages.slice(0, 5)), true);
});

test("orphaned passive context is dropped instead of attaching to an earlier card", () => {
  const notice = { role: "custom", customType: "job-result", display: true, content: "job done" };
  const afterNotice = collectToolResults([
    user("u1"), assistant("a1", [toolCall("tc1")]), toolResult("tc1"), notice, passive("stale"),
  ]);
  assert.equal(afterNotice.get("tc1").passiveContext, undefined);
  const afterText = collectToolResults([
    user("u1"), assistant("a1", [toolCall("tc1")]), toolResult("tc1"), assistant("a2", undefined, "hi"), passive("stale"),
  ]);
  assert.equal(afterText.get("tc1").passiveContext, undefined);
  const afterUser = collectToolResults([
    user("u1"), assistant("a1", [toolCall("tc1")]), toolResult("tc1"), user("u2"), passive("stale"),
  ]);
  assert.equal(afterUser.get("tc1").passiveContext, undefined);
  // A second context after the batch already took one is orphaned too.
  const twice = collectToolResults([
    user("u1"), assistant("a1", [toolCall("tc1")]), toolResult("tc1"), passive("first"), passive("second"),
  ]);
  assert.equal(twice.get("tc1").passiveContext, "first");
});

test("passive context keeps line breaks and indentation; blank context attaches nothing", () => {
  assert.equal(
    sanitizePassiveToolContext("\n\x1b[31mUse\x1b[0m\tboth  \r\n\n\n\n  results\x07\n\n"),
    "Use\tboth\n\n  results",
  );
  assert.equal(sanitizePassiveToolContext([{ type: "text", text: "line one" }, { type: "text", text: "line two" }]), "line one\nline two");
  // Lines holding only whitespace count as blank for the blank-line cap.
  assert.equal(sanitizePassiveToolContext("a\n \n\u00a0\n\t\nb"), "a\n\nb");
  const results = collectToolResults([user("u1"), assistant("a1", [toolCall("tc1")]), toolResult("tc1"), passive(" \t\x1b[0m\n")]);
  assert.equal(results.get("tc1").passiveContext, undefined);
});

test("malformed or hostile passive context never breaks the transcript", () => {
  // Imported and hand-edited session files can carry any content shape.
  for (const content of [undefined, null, 5, { a: 1 }, [null], [{ type: "text" }]]) {
    const results = collectToolResults([
      user("u1"), assistant("a1", [null, toolCall("tc1")]), toolResult("tc1"), { ...passive(""), content },
    ]);
    assert.equal(results.get("tc1").passiveContext, undefined, `content ${JSON.stringify(content)}`);
  }
  // Bidi overrides and zero-width characters could visually rewrite the line.
  assert.equal(sanitizePassiveToolContext("safe\u202Etxet\u200B tail"), "safetxet tail");
  assert.equal(sanitizePassiveToolContext("a".repeat(5000)).length, 2000);
  // A huge whitespace run stays linear (a backtracking trim regex would hang
  // here), and the cap never leaves trailing whitespace behind.
  assert.equal(sanitizePassiveToolContext(`a${" ".repeat(200_000)}b`), "a");
  assert.equal(sanitizePassiveToolContext(`${"a".repeat(1999)}\n\nb`), "a".repeat(1999));
});
