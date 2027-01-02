import assert from "node:assert/strict";
import test from "node:test";

const { MAX_RESULT_CHARS, parseJobResult } = await import("./result.ts");

const parse = (answer) => parseJobResult(answer);

test("empty answers have no result", () => {
  for (const answer of ["", "   ", "\n\n", "\r\n \t\r\n"]) {
    assert.deepEqual(parse(answer), { verdict: "worked", result: null });
  }
});

test("Result, No change and Failed labels set the verdict and text", () => {
  assert.deepEqual(parse("Result: All tests pass."), { verdict: "worked", result: "All tests pass." });
  assert.deepEqual(parse("No change: Nothing moved today."), { verdict: "unchanged", result: "Nothing moved today." });
  assert.deepEqual(parse("Failed: The build broke."), { verdict: "failed", result: "The build broke." });
});

test("labels are case-insensitive and the last marker wins", () => {
  assert.deepEqual(parse("RESULT: upper"), { verdict: "worked", result: "upper" });
  assert.deepEqual(parse("no change: lower"), { verdict: "unchanged", result: "lower" });
  assert.deepEqual(parse("fAiLeD: mixed"), { verdict: "failed", result: "mixed" });
  assert.deepEqual(parse("Result: first\nFailed: last"), { verdict: "failed", result: "last" });
  assert.deepEqual(parse("Failed: first\nResult: last"), { verdict: "worked", result: "last" });
  assert.deepEqual(parse("Intro line\nNo change: same\nResult: done"), { verdict: "worked", result: "done" });
});

test("leading markdown and matching trailing emphasis are ignored", () => {
  const cases = [
    ["**Result:** all good", "worked", "all good"],
    ["**Result**: all good", "worked", "all good"],
    ["_Result: all good_", "worked", "all good"],
    ["__No change:__ nothing changed", "unchanged", "nothing changed"],
    ["> Failed: it broke", "failed", "it broke"],
    ["- Result: listed", "worked", "listed"],
    ["* No change: bulleted", "unchanged", "bulleted"],
    ["### **Result:** heading", "worked", "heading"],
    ["`Result: code`", "worked", "code"],
    ["> - **Failed:** nested", "failed", "nested"],
    ["1. Result: numbered", "worked", "numbered"],
    ["2) **No change:** numbered", "unchanged", "numbered"],
    ["Result: **bold text**", "worked", "bold text"],
    ["Result: _italic_ and `code`", "worked", "italic and code"],
    ["Failed: [details](https://example.test)", "failed", "details"],
    ["**Failed: wrapped**", "failed", "wrapped"],
    ["Result: trailing emphasis**", "worked", "trailing emphasis"],
  ];
  for (const [line, verdict, result] of cases) {
    assert.deepEqual(parse(line), { verdict, result }, line);
  }
});

test("a marker only counts in the last 10 non-empty lines outside a code fence", () => {
  const ten = ["Result: tenth from end"];
  for (let i = 0; i < 9; i++) ten.push(`line ${i + 1}`);
  assert.deepEqual(parse(ten.join("\n")), { verdict: "worked", result: "tenth from end" });

  const eleven = ["Result: too far", "line 0"];
  for (let i = 0; i < 9; i++) eleven.push(`line ${i + 1}`);
  assert.deepEqual(parse(eleven.join("\n")), { verdict: "worked", result: "Result: too far" });

  const fenced = [
    "Result: real",
    "```",
    "Failed: inside a fence",
    "```",
  ];
  assert.deepEqual(parse(fenced.join("\n")), { verdict: "worked", result: "real" });

  const tildeFence = [
    "No change: real",
    "~~~txt",
    "Failed: inside a tilde fence",
    "~~~",
  ];
  assert.deepEqual(parse(tildeFence.join("\n")), { verdict: "unchanged", result: "real" });

  const onlyFenced = ["Summary line", "```", "Failed: not a result", "```"];
  assert.deepEqual(parse(onlyFenced.join("\n")), { verdict: "worked", result: "Summary line" });

  // Fence delimiters themselves are not prose lines.
  const delimiters = [
    "Failed: answer",
    "```",
    "code",
    "```",
    "More text",
  ];
  assert.deepEqual(parse(delimiters.join("\n")), { verdict: "failed", result: "answer" });

  // A closed fence followed by prose works again.
  const reopened = ["Result: before", "```", "No change: fenced", "```", "Failed: after"];
  assert.deepEqual(parse(reopened.join("\n")), { verdict: "failed", result: "after" });
});

test("without a marker: worked with the first non-empty line, markdown stripped", () => {
  assert.deepEqual(parse("\n\n  Plain first line  \nSecond line"), { verdict: "worked", result: "Plain first line" });
  assert.deepEqual(parse("## **Hello** _world_ [link](https://example.test) `code`\nmore"),
    { verdict: "worked", result: "Hello world link code" });
  assert.deepEqual(parse("> - **Quoted** item"), { verdict: "worked", result: "Quoted item" });
});

test("clipped to 200 characters with an ellipsis, never splitting a surrogate pair", () => {
  assert.equal(MAX_RESULT_CHARS, 200);
  const exact = "a".repeat(200);
  assert.deepEqual(parse(`Result: ${exact}`), { verdict: "worked", result: exact });

  const over = "b".repeat(201);
  const clipped = parse(`Result: ${over}`).result;
  assert.equal(clipped, `${"b".repeat(199)}…`);
  assert.equal(Array.from(clipped).length, 200);

  const pairAtBoundary = `${"a".repeat(198)}😀bc`;
  const kept = parse(`Result: ${pairAtBoundary}`).result;
  assert.equal(kept, `${"a".repeat(198)}😀…`);
  assert.equal(Array.from(kept).length, 200);
  assert.ok(kept.endsWith("😀…"));

  const longFallback = "c".repeat(205);
  assert.deepEqual(parse(longFallback), { verdict: "worked", result: `${"c".repeat(199)}…` });
});
