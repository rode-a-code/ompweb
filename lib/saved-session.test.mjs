import assert from "node:assert/strict";
import test from "node:test";
import { completeSavedAnswer } from "./saved-session.ts";

const row = (text) => ({ role: "user", content: text, timestamp: 1 });
const context = (ids) => ({ messages: ids.map(row), entryIds: ids, thinkingLevel: "off", model: null });
const tree = [{ entry: { id: "e1" }, children: [] }];

/** A whole saved view of `ids`, frozen so a completion that wrote into it would throw. */
function savedCopy(ids = ["e1", "e2"]) {
  const data = { sessionId: "s1", filePath: "/s1.jsonl", tree: Object.freeze([...tree]), leafId: ids.at(-1), context: context(ids) };
  Object.freeze(data.context.messages);
  Object.freeze(data.context.entryIds);
  Object.freeze(data.context);
  return { data: Object.freeze(data), check: { count: ids.length, rows: "a".repeat(64), tree: "b".repeat(64) } };
}

/** An answer to `saved`: `ids` are the rows after the first `savedCount`. */
const answer = (ids, fields = {}) => ({
  sessionId: "s1", filePath: "/s1.jsonl", tree: [], leafId: ids.at(-1) ?? "e2", info: { messageCount: 2 + ids.length },
  context: { ...context(ids), model: { provider: "p", modelId: "m" } }, ...fields,
});

test("an unchanged session is the copy's rows and tree under the answer's metadata", () => {
  const saved = savedCopy();
  const whole = completeSavedAnswer(answer([], { savedCount: 2, savedTree: true }), saved);
  assert.deepEqual(whole.context.entryIds, ["e1", "e2"]);
  assert.equal(whole.context.messages[0], saved.data.context.messages[0], "the row on screen is the same object, so it does not render again");
  assert.equal(whole.tree, saved.data.tree);
  assert.deepEqual(whole.context.model, { provider: "p", modelId: "m" });
  assert.equal(whole.info.messageCount, 2);
  assert.equal("savedCount" in whole || "savedTree" in whole, false);
  assert.notEqual(whole.context, saved.data.context, "the caller assigns to the result's context");
  assert.notEqual(whole, saved.data);
});

test("a grown session appends the new rows and takes the answer's tree when it differs", () => {
  const saved = savedCopy();
  const grownTree = [{ entry: { id: "e1" }, children: [{ entry: { id: "e3" }, children: [] }] }];
  const whole = completeSavedAnswer(answer(["e3"], { savedCount: 2, tree: grownTree }), saved);
  assert.deepEqual(whole.context.entryIds, ["e1", "e2", "e3"]);
  assert.deepEqual(whole.context.messages.map((message) => message.content), ["e1", "e2", "e3"]);
  assert.equal(whole.tree, grownTree);
  assert.deepEqual(saved.data.context.entryIds, ["e1", "e2"]);
});

test("an answer that left nothing out is used as it is", () => {
  const whole = answer(["e1"]);
  assert.equal(completeSavedAnswer(whole, savedCopy()), whole);
  assert.equal(completeSavedAnswer(whole, null), whole);
});

test("an answer that does not fit the sent copy completes to nothing", () => {
  const saved = savedCopy();
  const cases = {
    "no copy was sent": [answer([], { savedCount: 2 }), null],
    "the copy has no check": [answer([], { savedCount: 2 }), { data: saved.data }],
    "another count than the one sent": [answer([], { savedCount: 1 }), saved],
    "a copy shorter than its check": [answer([], { savedCount: 2 }), { data: savedCopy(["e1"]).data, check: saved.check }],
    "arrays of different length": [{ ...answer(["e3"], { savedCount: 2 }), context: { ...context(["e3"]), entryIds: [] } }, saved],
    "an id the copy already holds": [answer(["e2"], { savedCount: 2 }), saved],
    "an id twice in the new rows": [answer(["e3", "e3"], { savedCount: 2 }), saved],
    "a saved tree without saved rows": [answer(["e1"], { savedTree: true }), saved],
  };
  for (const [name, [given, copy]] of Object.entries(cases)) assert.equal(completeSavedAnswer(given, copy), null, name);
});
