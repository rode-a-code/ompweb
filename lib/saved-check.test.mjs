import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

const { savedRowsText, savedTreeText, formatSavedParam, parseSavedParam } = await import("./saved-check.ts");

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

test("the rows and tree texts are the answer's own serialization of them", () => {
  const entryIds = ["u1", "a1", "r1"];
  const messages = [
    { role: "user", content: "hi" },
    { role: "assistant", content: [{ type: "text", text: "yo" }], origin: undefined },
    { role: "toolResult", toolCallId: "c1", content: "x" },
  ];
  assert.equal(savedRowsText(entryIds, messages, 2), JSON.stringify([["u1", "a1"], messages.slice(0, 2)]));
  // A field that is undefined is not serialized, so it is not hashed: the server's row and the browser's parsed copy of it hash the same.
  const answer = JSON.parse(JSON.stringify({ context: { entryIds, messages }, tree: [{ entry: { id: "u1" }, children: [] }] }));
  for (const count of [0, 1, 3, 10]) {
    assert.equal(sha256(savedRowsText(entryIds, messages, count)), sha256(savedRowsText(answer.context.entryIds, answer.context.messages, count)));
  }
  assert.equal(savedRowsText([], [], 0), "[[],[]]");
  assert.equal(savedRowsText(entryIds, messages, 10), JSON.stringify([entryIds, messages]), "a count past the rows takes what there is");
  assert.equal(savedTreeText(answer.tree), JSON.stringify(answer.tree));
  assert.equal(savedTreeText([]), "[]");
});

test("?saved= is <count>.<rows hash>.<tree hash>, and only its exact form is a check", () => {
  const rows = "a".repeat(64);
  const tree = "0123456789abcdef".repeat(4);
  assert.deepEqual(parseSavedParam(`3.${rows}.${tree}`), { count: 3, rows, tree });
  assert.deepEqual(parseSavedParam(`999999999.${rows}.${tree}`), { count: 999999999, rows, tree });
  assert.equal(formatSavedParam({ count: 3, rows, tree }), `3.${rows}.${tree}`);
  assert.deepEqual(parseSavedParam(formatSavedParam({ count: 1, rows, tree })), { count: 1, rows, tree });
  for (const raw of [
    null, undefined, "", "3", `3.${rows}`, `3.${rows}.${tree}.x`, `x.3.${rows}.${tree}`,
    `0.${rows}.${tree}`, `01.${rows}.${tree}`, `1000000000.${rows}.${tree}`, `-1.${rows}.${tree}`, `1.5.${rows}.${tree}`, `1e2.${rows}.${tree}`,
    `3.${rows.toUpperCase()}.${tree}`, `3.${rows}.${tree.slice(0, 63)}`, `3.${rows}.${tree}x`, `3.${rows}.${tree}.`,
    ` 3.${rows}.${tree}`, `3.${rows}.${tree} `, `3.${rows}.${tree}\n`, `3. ${rows}.${tree}`, `3.${rows}.${tree}\u0000`,
  ]) {
    assert.equal(parseSavedParam(raw), null, JSON.stringify(raw));
  }
});
