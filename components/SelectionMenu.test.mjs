import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test from "node:test";

const { buildQuotedDraft } = await import("./SelectionMenu.tsx");

test("every selected line becomes a quote line that keeps its indentation", () => {
  assert.equal(buildQuotedDraft("", "if (x) {\n    return x;\n}"), "> if (x) {\n>     return x;\n> }\n\n");
});

test("empty selected lines stay in the quote as a bare >", () => {
  assert.equal(buildQuotedDraft("", "first\n\n  \nsecond"), "> first\n>\n>\n> second\n\n");
});

test("blank lines at the edges of the selection are not quoted", () => {
  assert.equal(buildQuotedDraft("", "\n\nfirst\n\n"), "> first\n\n");
});

test("the quote follows the existing draft after a blank line and the text ends on an empty line", () => {
  assert.equal(buildQuotedDraft("What about\n\n", "this part"), "What about\n\n> this part\n\n");
});

test("a whitespace-only draft counts as empty", () => {
  assert.equal(buildQuotedDraft(" \n", "this part"), "> this part\n\n");
});
