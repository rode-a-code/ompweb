import assert from "node:assert/strict";
import test from "node:test";

const { unsavedMessages, withLiveMessages, nextFoldState, currentRunStart, INITIAL_FOLD_STATE, sendingSince } = await import("./chat-run.ts");

const reply = (timestamp, text = "r") => ({ role: "assistant", content: [{ type: "text", text }], timestamp });
const notice = (timestamp, text) => ({ role: "custom", customType: "goal-continuation", content: text, timestamp });
const prompt = (timestamp, text = "p") => ({ role: "user", content: text, timestamp });

test("finished messages stay, in order, until the transcript holds each one", () => {
  const unsaved = [reply(2), notice(3, "go on"), reply(4)];
  // A custom message is stamped again when written.
  assert.deepEqual(unsavedMessages(unsaved, [prompt(1), reply(2)]), [unsaved[1], unsaved[2]]);
  assert.deepEqual(unsavedMessages(unsaved, [prompt(1), reply(2), notice(9, "go on")]), [unsaved[2]]);
  assert.equal(unsavedMessages(unsaved, [prompt(1)]), unsaved, "nothing saved yet: the same array");
});

test("a finished message the transcript passed over is given up: omp never saves it", () => {
  // An error turn omp retried, a refusal: the reply that finished after it is saved, it is not.
  assert.deepEqual(unsavedMessages([reply(2, "429")], [prompt(1), reply(4)]), []);
  assert.deepEqual(unsavedMessages([notice(2, "lost")], [prompt(1), reply(4)]), []);
  // A prompt carries the time it was typed, which says nothing about the order of saving.
  const unsaved = [reply(20)];
  assert.equal(unsavedMessages(unsaved, [prompt(10), prompt(30)]), unsaved);
});

test("one saved notice matches one finished notice, not every identical one", () => {
  const unsaved = [notice(1, "tick"), notice(2, "tick")];
  assert.equal(unsavedMessages(unsaved, [notice(3, "tick")]).length, 1);
});

test("unsaved and streaming messages take their place by time, after the prompt this tab showed", () => {
  const steer = prompt(30, "steer");
  const { messages, entryIds } = withLiveMessages([prompt(10), steer], ["e1"], [reply(20)], reply(40, "next"));
  assert.deepEqual(messages.map((m) => m.timestamp), [10, 20, 30, 40]);
  assert.deepEqual(entryIds, ["e1", "", "", ""]);
  // The optimistic bubble carries the browser's clock, which may run ahead of omp's.
  const optimistic = prompt(500);
  assert.deepEqual(withLiveMessages([optimistic], [], [], reply(40), optimistic).messages.map((m) => m.timestamp), [500, 40]);
});

test("a reply finished before a steer arrived stays ahead of it, though the steer was typed earlier", () => {
  // Typed at 15, delivered after the reply that started at 20: the transcript will save it in that order.
  const steer = prompt(15, "steer");
  const before = reply(20);
  const { messages } = withLiveMessages([prompt(10), steer], ["e1"], [before], reply(40, "next"), steer, [{ timestamp: 15, after: [before] }]);
  assert.deepEqual(messages.map((m) => m.timestamp), [10, 20, 15, 40]);
});

const foldInput = (open, turnKeys, unfinished, away = false, { attached = true, awaiting = [] } = {}) => ({
  open, turnKeys, attached, isUnfinished: (i) => unfinished.includes(turnKeys[i]), isAwaitingReply: (i) => awaiting.includes(turnKeys[i]), readerAway: () => away,
});

test("a run keeps the unfinished tail and every new turn open until it ends", () => {
  // Attached after a reload: turn b is mid-run (a steer prompt after it has not answered yet).
  let state = nextFoldState(INITIAL_FOLD_STATE, foldInput(true, ["a", "b", "c"], ["b", "c"]));
  assert.equal(currentRunStart(state, ["a", "b", "c", "d"]), 1);
  // Older history loaded in front stays folded.
  assert.equal(currentRunStart(state, ["z", "a", "b", "c"]), 2);
  state = nextFoldState(state, foldInput(false, ["a", "b", "c", "d"], []));
  assert.equal(currentRunStart(state, ["a", "b", "c", "d"]), 4);
  assert.equal(state.kept.size, 0);
});

test("a run that starts now owns only the prompt it answers, not a turn left unfinished before it", () => {
  // omp was killed during turn b; its agent_start comes before the new prompt's echo.
  const started = nextFoldState(INITIAL_FOLD_STATE, foldInput(true, ["a", "b"], ["b"], false, { attached: false }));
  assert.equal(currentRunStart(started, ["a", "b"]), 2);
  assert.equal(currentRunStart(started, ["a", "b", "c"]), 2);
  // The prompt is already shown: it is the run's.
  const shown = nextFoldState(INITIAL_FOLD_STATE, foldInput(true, ["a", "b", "c"], ["b", "c"], false, { attached: false, awaiting: ["c"] }));
  assert.equal(currentRunStart(shown, ["a", "b", "c"]), 2);
});

test("a prompt on its way to omp counts as a run from the send", () => {
  const held = (state, mode = "prompt", createdAt = 5) => ({ state, mode, createdAt });
  assert.equal(sendingSince([]), null);
  for (const state of ["sending", "held", "delivering"]) assert.equal(sendingSince([held(state)]), 5, state);
  assert.equal(sendingSince([held("failed"), held("waiting_host"), held("held", "steer"), held("held", "followUp")]), null);
  // A browser entry with no connection, a retry pending or behind an earlier message is not a run yet.
  for (const phase of ["queued", "connecting", "waiting"]) {
    assert.equal(sendingSince([{ ...held("sending"), stage: { phase } }]), null, phase);
  }
  for (const phase of ["sending", "failed"]) {
    assert.equal(sendingSince([{ ...held("sending"), stage: { phase } }]), 5, phase);
  }
});

test("a run that ends while the reader is away leaves its turns open", () => {
  let state = nextFoldState(INITIAL_FOLD_STATE, foldInput(true, ["a"], []));
  assert.equal(currentRunStart(state, ["a"]), 1, "a finished turn is not part of the new run");
  state = nextFoldState(state, foldInput(false, ["a", "b"], [], true));
  assert.deepEqual([...state.kept], ["b"]);
});
