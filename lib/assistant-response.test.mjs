import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { hasVisibleAssistantContent } = await jiti.import("./assistant-response.ts");

const thinkingOnly = {
  role: "assistant",
  content: [{ type: "thinking", thinking: "Let me think through the options carefully." }],
};
const textReply = { role: "assistant", content: [{ type: "text", text: "hi" }] };
const toolCallOnly = {
  role: "assistant",
  content: [{ type: "toolCall", toolCallId: "c1", toolName: "read", input: {} }],
};

test("hasVisibleAssistantContent is unchanged: thinking alone is not visible content", () => {
  assert.equal(hasVisibleAssistantContent(thinkingOnly), false);
  assert.equal(hasVisibleAssistantContent(textReply), true);
  assert.equal(hasVisibleAssistantContent(toolCallOnly), false);
});
