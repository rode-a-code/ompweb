export const MAX_RESULT_CHARS = 200;

export interface JobResult {
  verdict: "worked" | "failed" | "unchanged";
  result: string | null;
}

const MARKER_RE = /^(Result|No change|Failed)[*_`~]*\s*:/i;
const MARKER_PREFIX_RE = /^[\s>#*_`~-]+/;

interface Fence {
  char: string;
  length: number;
}

function clipLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > MAX_RESULT_CHARS ? `${chars.slice(0, MAX_RESULT_CHARS - 1).join("")}…` : flat;
}

function openingFence(line: string): Fence | null {
  const match = /^(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const marker = match[1];
  if (marker[0] === "`" && match[2].includes("`")) return null;
  return { char: marker[0], length: marker.length };
}

function closesFence(line: string, fence: Fence): boolean {
  const trimmed = line.trimEnd();
  if (trimmed.length < fence.length) return false;
  let count = 0;
  while (count < trimmed.length && trimmed[count] === fence.char) count++;
  return count >= fence.length && count === trimmed.length;
}

function proseLines(lines: string[]): string[] {
  const result: string[] = [];
  let fence: Fence | null = null;
  for (const line of lines) {
    const start = line.trimStart();
    if (fence) {
      if (closesFence(start, fence)) fence = null;
      continue;
    }
    const opened = openingFence(start);
    if (opened) {
      fence = opened;
      continue;
    }
    if (line.trim() !== "") result.push(line.trim());
  }
  return result;
}

function stripLeadingMarkdown(line: string): string {
  let text = line.trim();
  for (;;) {
    const next = text
      .replace(/^>\s?/, "")
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+[.)]\s+/, "")
      .trimStart();
    if (next === text) return text;
    text = next;
  }
}

function stripInlineMarkdown(text: string): string {
  let out = text;
  out = out.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  out = out.replace(/`([^`]*)`/g, "$1");
  out = out.replace(/\*\*([^*]+)\*\*/g, "$1");
  out = out.replace(/__([^_]+)__/g, "$1");
  out = out.replace(/~~([^~]+)~~/g, "$1");
  out = out.replace(/(^|[^\w*])\*([^*]+)\*(?=[^\w*]|$)/g, "$1$2");
  out = out.replace(/(^|[^\w])_([^_]+)_(?=[^\w]|$)/g, "$1$2");
  out = out.replace(/^[*_`~]+/, "").replace(/[*_`~]+$/, "");
  return out.trim();
}

function resultMarker(line: string): { verdict: JobResult["verdict"]; text: string } | null {
  const stripped = line.trim().replace(/^(?:\d+[.)]\s+)?/, "").replace(MARKER_PREFIX_RE, "");
  const match = MARKER_RE.exec(stripped);
  if (!match) return null;
  const label = match[1].toLowerCase();
  const verdict = label === "failed" ? "failed" : label === "no change" ? "unchanged" : "worked";
  return { verdict, text: stripInlineMarkdown(stripped.slice(match[0].length)) };
}

export function parseJobResult(answer: string): JobResult {
  if (answer.trim() === "") return { verdict: "worked", result: null };
  const lines = answer.split(/\r\n?|\n/);
  const prose = proseLines(lines);
  for (let index = prose.length - 1, checked = 0; index >= 0 && checked < 10; index--, checked++) {
    const marker = resultMarker(prose[index]);
    if (marker) return { verdict: marker.verdict, result: clipLine(marker.text) };
  }
  const first = lines.find((line) => line.trim() !== "") ?? "";
  const plain = stripInlineMarkdown(stripLeadingMarkdown(first));
  return { verdict: "worked", result: clipLine(plain) };
}
