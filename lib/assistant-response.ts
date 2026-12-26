import { isRecord } from "./type-guards";

/**
 * Whether a finished message has anything to keep on screen until its saved copy lands. An error alone does not:
 * omp never saves the ones it retries, and it saves the others a moment later.
 */
export function hasContentToHold(value: unknown): boolean {
  if (!isRecord(value) || value.role !== "assistant" || hasVisibleAssistantContent(value)) return true;
  return Array.isArray(value.content) && value.content.some((block) => isRecord(block)
    && (block.type === "toolCall" || (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim().length > 0)));
}

/** Tool calls and empty assistant envelopes are not a response. */
export function hasVisibleAssistantContent(value: unknown): boolean {
  if (!isRecord(value) || value.role !== "assistant") return false;
  if (!Array.isArray(value.content)) return typeof value.content === "string" && value.content.trim().length > 0;
  return value.content.some((block) => {
    if (!isRecord(block)) return false;
    if (block.type === "text") return typeof block.text === "string" && block.text.trim().length > 0;
    if (block.type === "image") return true;
    return false;
  });
}
