import assert from "node:assert/strict";
import test from "node:test";

const {
  USAGE_RESET_CONTINUATION,
  activePromptKey,
  filterTimelinePrompts,
  formatPromptTime,
  isOwnPromptMessage,
  loadedPromptIndex,
  mergeTimelinePrompts,
  ownPromptText,
  promptPreview,
  sampleTimelinePrompts,
  sessionPromptRow,
} = await import("./prompt-timeline.ts");

test("own prompts are typed user text, steers and images-only; automated user turns are excluded", () => {
  assert.equal(isOwnPromptMessage({ role: "user", content: "hello" }), true);
  assert.equal(isOwnPromptMessage({ role: "user", content: [{ type: "text", text: "hello" }], attribution: "user", steering: true }), true);
  assert.equal(isOwnPromptMessage({ role: "user", content: [{ type: "text", text: "" }, { type: "image", data: "x" }] }), true);

  for (const kind of ["session", "github", "wakeup", "job"]) {
    assert.equal(isOwnPromptMessage({ role: "user", content: "[Message from ...] body", origin: { v: 1, kind, sentAt: "2026-01-01T00:00:00.000Z" } }), false, kind);
  }
  assert.equal(isOwnPromptMessage({ role: "user", content: "summary", branchSummary: true }), false);
  assert.equal(isOwnPromptMessage({ role: "user", content: "agent sent", attribution: "agent" }), false);
  assert.equal(isOwnPromptMessage({ role: "user", content: USAGE_RESET_CONTINUATION }), false);
  assert.equal(isOwnPromptMessage({ role: "user", content: [{ type: "text", text: USAGE_RESET_CONTINUATION }, { type: "image", data: "x" }] }), true);
  // Saved without its origin record: the fixed first line still tells.
  assert.equal(isOwnPromptMessage({ role: "user", content: "[Wake-up you set for yourself on 2026-12-31 at 20:09, due 2026-12-31T20:10:49+01:00. Sent by omp-web, not typed by the user.]\n\nCheck the build." }), false);
  assert.equal(isOwnPromptMessage({ role: "user", content: `[Scheduled job "Nightly", due 2027-01-02T08:00:00+01:00. Sent by omp-web, not typed by the user. Nobody is watching: decide small things yourself. End your last answer with one line: "Result: <one short sentence>", "No change: <one short sentence>" or "Failed: <one short sentence>".]\n\nCheck the build.` }), false);
  for (const prefix of ["<task-notification>", "  <system-reminder>", "<system-notice>\n"]) {
    assert.equal(isOwnPromptMessage({ role: "user", content: `${prefix} text` }), false, prefix);
  }
  assert.equal(isOwnPromptMessage({ role: "assistant", content: "hi" }), false);
  assert.equal(isOwnPromptMessage({ role: "custom", content: "compaction" }), false);
  const skill = { role: "custom", customType: "skill-prompt", display: true, attribution: "user", content: "expanded", details: { name: "demo", args: "do it", prompt: "/skill:demo do it" } };
  assert.equal(isOwnPromptMessage(skill), true);
  assert.equal(isOwnPromptMessage({ ...skill, attribution: "agent" }), false);
  assert.equal(isOwnPromptMessage({ ...skill, display: false }), false);
  assert.equal(isOwnPromptMessage({ ...skill, customType: "note" }), false);
  assert.equal(ownPromptText(skill), "/skill:demo do it");
  assert.equal(ownPromptText({ ...skill, details: { prompt: "/skill:plain" } }), "/skill:plain");
  assert.equal(ownPromptText({ ...skill, details: {} }), "");
});

test("preview strips markdown and collapses whitespace, capped to 200 code points", () => {
  assert.equal(promptPreview("## Refactor\n```ts\nconst a = 1;\n```\nCan we simplify the  **context** bar?"), "Refactor Can we simplify the context bar?");
  assert.equal(promptPreview([{ type: "text", text: "one" }, { type: "text", text: "two" }]), "one two");
  assert.equal(promptPreview([{ type: "text", text: "" }, { type: "image", data: "x" }]), "");
  const emoji = "😀".repeat(150);
  const preview = promptPreview(emoji);
  assert.ok(preview.length <= 200);
  assert.equal(preview.includes("\uFFFD"), false);
  assert.equal(preview, "😀".repeat(100));
});

test("merge keeps server rows in order, marks earlier history, drops stale rows and merges live prompts", () => {
  const serverRows = [
    { entryId: "u1", timestamp: 1000, preview: "first", hasImages: false },
    { entryId: "u2", timestamp: 2000, preview: "second", hasImages: false },
  ];
  const messages = [
    { role: "user", content: "first", timestamp: 1000, attribution: "user" },
    { role: "assistant", content: [{ type: "text", text: "reply" }] },
    { role: "user", content: "third", timestamp: 3000, attribution: "user" },
    { role: "user", content: "[Message from omp-web session x] body", origin: { v: 1, kind: "session", sentAt: "2026-01-01T00:00:00.000Z" }, timestamp: 3100 },
    { role: "user", content: "summary", branchSummary: true, timestamp: 3200 },
    { role: "user", content: "agent sent", attribution: "agent", timestamp: 3300 },
    { role: "user", content: USAGE_RESET_CONTINUATION, timestamp: 3400 },
    { role: "user", content: "<task-notification> done", timestamp: 3500 },
  ];
  const entryIds = ["u1", "a1", "u3", "o2", "bs4", "ag5", "ur6", "tn7"];

  const prompts = mergeTimelinePrompts({ sessionRows: serverRows, messages, entryIds, held: [], hasCompaction: false, showPreCompactionHistory: false });
  assert.deepEqual(prompts.map((p) => [p.key, p.text, p.loaded, p.queued, p.messageIndex]), [
    ["u1", "first", true, false, 0],
    ["u3", "third", true, false, 2],
  ]);

  const compact = mergeTimelinePrompts({
    sessionRows: serverRows,
    messages: [{ role: "assistant", content: [] }, { role: "user", content: "third", timestamp: 3000 }],
    entryIds: ["a1", "u3"],
    held: [],
    hasCompaction: true,
    showPreCompactionHistory: false,
  });
  assert.deepEqual(compact.map((p) => [p.key, p.loaded, p.messageIndex]), [["u1", false, null], ["u2", false, null], ["u3", true, 1]]);

  const full = mergeTimelinePrompts({
    sessionRows: serverRows,
    messages: [{ role: "user", content: "first", timestamp: 1000 }, { role: "user", content: "second", timestamp: 2000 }, { role: "user", content: "third", timestamp: 3000 }],
    entryIds: ["u1", "u2", "u3"],
    held: [],
    hasCompaction: true,
    showPreCompactionHistory: true,
  });
  assert.deepEqual(full.map((p) => [p.key, p.loaded, p.messageIndex]), [["u1", true, 0], ["u2", true, 1], ["u3", true, 2]]);
});

test("skill prompts are listed by their typed invocation and dedupe against their queued row", () => {
  const skill = (extra = {}) => ({
    role: "custom",
    customType: "skill-prompt",
    display: true,
    attribution: "user",
    content: "<skill>Expanded instructions</skill>\nUser: do it",
    details: { name: "demo", args: "do it", prompt: "/skill:demo do it" },
    timestamp: 5005,
    ...extra,
  });
  const held = [{ id: "h1", message: "/skill:demo do it", createdAt: 5000 }];
  const correlated = mergeTimelinePrompts({
    sessionRows: [],
    messages: [skill({ clientMessageId: "h1" })],
    entryIds: ["c1"],
    held,
    hasCompaction: false,
    showPreCompactionHistory: false,
  });
  assert.deepEqual(correlated, [{ key: "c1", text: "/skill:demo do it", at: 5005, images: false, queued: false, loaded: true, messageIndex: 0 }]);

  const legacy = mergeTimelinePrompts({
    sessionRows: [],
    messages: [skill(), skill({ attribution: "agent", timestamp: 6000 }), skill({ display: false, timestamp: 6001 })],
    entryIds: ["c1", "c2", "c3"],
    held: [{ id: "h9", message: "/skill:demo do it", createdAt: 5000 }],
    hasCompaction: false,
    showPreCompactionHistory: false,
  });
  assert.deepEqual(legacy, [{ key: "c1", text: "/skill:demo do it", at: 5005, images: false, queued: false, loaded: true, messageIndex: 0 }]);

  const plain = mergeTimelinePrompts({
    sessionRows: [],
    messages: [skill({ details: { prompt: "/skill:plain" }, timestamp: 7000 })],
    entryIds: ["c4"],
    held: [],
    hasCompaction: false,
    showPreCompactionHistory: false,
  });
  assert.equal(plain[0].text, "/skill:plain");
});

test("a loaded prompt keeps its message index before an entry id exists", () => {
  const messages = [
    { role: "user", content: "with client id", clientMessageId: "h1", timestamp: 100 },
    { role: "assistant", content: [] },
    { role: "user", content: "awaiting save", timestamp: 200 },
  ];
  const prompts = mergeTimelinePrompts({ sessionRows: [], messages, entryIds: ["", "", ""], held: [], hasCompaction: false, showPreCompactionHistory: false });
  assert.deepEqual(prompts.map((p) => [p.key, p.loaded, p.messageIndex]), [["h1", true, 0], ["pending:200", true, 2]]);
  const index = loadedPromptIndex(prompts);
  assert.deepEqual([...index.entries()], [["h1", 0], ["pending:200", 2]]);
  assert.equal(activePromptKey(prompts, index, 1, false), "h1");
});

test("merge adds queued held prompts, excludes origin ones and dedupes once saved", () => {
  const held = [
    { id: "h1", message: "queued one", createdAt: 5000 },
    { id: "h2", message: "wake-up body", createdAt: 5100, origin: { v: 1, kind: "wakeup", sentAt: "2026-01-01T00:00:00.000Z" } },
  ];
  const before = mergeTimelinePrompts({ sessionRows: [], messages: [], entryIds: [], held, hasCompaction: false, showPreCompactionHistory: false });
  assert.deepEqual(before, [{ key: "h1", text: "queued one", at: 5000, images: false, queued: true, loaded: false, messageIndex: null }]);

  const correlated = mergeTimelinePrompts({
    sessionRows: [],
    messages: [{ role: "user", content: "queued one", clientMessageId: "h1", timestamp: 5005 }],
    entryIds: [""],
    held,
    hasCompaction: false,
    showPreCompactionHistory: false,
  });
  assert.deepEqual(correlated, [{ key: "h1", text: "queued one", at: 5005, images: false, queued: false, loaded: true, messageIndex: 0 }]);

  const saved = mergeTimelinePrompts({
    sessionRows: [],
    messages: [{ role: "user", content: "queued one", clientMessageId: "h3", timestamp: 5005 }],
    entryIds: ["saved-1"],
    held: [{ id: "h3", message: "queued one", createdAt: 5000 }],
    hasCompaction: false,
    showPreCompactionHistory: false,
  });
  assert.deepEqual(saved.map((p) => [p.key, p.queued, p.loaded]), [["saved-1", false, true]]);

  // Older omp saves no clientMessageId: same text/time on the tail counts as the saved copy.
  const legacy = mergeTimelinePrompts({
    sessionRows: [],
    messages: [{ role: "user", content: "queued one", timestamp: 5005 }],
    entryIds: [""],
    held: [{ id: "h4", message: "queued one", createdAt: 5000 }],
    hasCompaction: false,
    showPreCompactionHistory: false,
  });
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].queued, false);
  assert.equal(legacy[0].key, "pending:5005");
});

test("loadedPromptIndex and activePromptKey track the prompt at the fold and at the bottom", () => {
  const prompts = [
    { key: "u1", text: "one", at: 1, images: false, queued: false, loaded: true, messageIndex: 0 },
    { key: "u2", text: "earlier", at: 2, images: false, queued: false, loaded: false, messageIndex: null },
    { key: "u3", text: "three", at: 3, images: false, queued: false, loaded: true, messageIndex: 2 },
    { key: "h1", text: "queued", at: 4, images: false, queued: true, loaded: false, messageIndex: null },
  ];
  const index = loadedPromptIndex(prompts);
  assert.deepEqual([...index.entries()], [["u1", 0], ["u3", 2]]);
  assert.equal(activePromptKey(prompts, index, null, true), "h1");
  assert.equal(activePromptKey(prompts, index, 0, false), "u1");
  assert.equal(activePromptKey(prompts, index, 1, false), "u1");
  assert.equal(activePromptKey(prompts, index, 2, false), "u3");
  assert.equal(activePromptKey(prompts, index, 3, false), "u3");
  assert.equal(activePromptKey([prompts[1]], new Map(), 0, false), null);
  assert.equal(activePromptKey([], new Map(), 0, true), null);
});

test("rail sampling keeps both ends plus active and pending keys in order", () => {
  const prompts = Array.from({ length: 100 }, (_, i) => ({ key: `p${i}`, text: `prompt ${i}`, at: i, images: false, queued: false, loaded: true }));
  const sampled = sampleTimelinePrompts(prompts, 20, ["p37", "p80"]);
  assert.ok(sampled.length <= 20);
  assert.equal(sampled[0].key, "p0");
  assert.equal(sampled.at(-1).key, "p99");
  assert.ok(sampled.some((p) => p.key === "p0"));
  assert.ok(sampled.some((p) => p.key === "p99"));
  assert.ok(sampled.some((p) => p.key === "p37"));
  assert.ok(sampled.some((p) => p.key === "p80"));
  const order = sampled.map((p) => Number(p.key.slice(1)));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.deepEqual(sampleTimelinePrompts(prompts.slice(0, 5), 20), prompts.slice(0, 5));
  assert.deepEqual(sampleTimelinePrompts(prompts, 1), [prompts[0]]);
  assert.deepEqual(sampleTimelinePrompts([], 20), []);
});

test("filter matches case-insensitively in thread order with highlight offsets in the text", () => {
  const prompts = [
    { key: "a", text: "Fix the parser bug", at: 1, images: false, queued: false, loaded: true },
    { key: "b", text: "Hello World", at: 2, images: false, queued: false, loaded: true },
    { key: "c", text: "a+b regex", at: 3, images: false, queued: false, loaded: true },
    { key: "d", text: "fix again", at: 4, images: false, queued: false, loaded: true },
  ];
  const fixed = filterTimelinePrompts(prompts, " FIX ");
  assert.deepEqual(fixed.map((r) => [r.prompt.key, r.match]), [["a", { start: 0, end: 3 }], ["d", { start: 0, end: 3 }]]);
  const parser = filterTimelinePrompts(prompts, "parser");
  assert.deepEqual(parser.map((r) => [r.prompt.key, r.match]), [["a", { start: 8, end: 14 }]]);
  const literal = filterTimelinePrompts(prompts, "a+b");
  assert.deepEqual(literal.map((r) => [r.prompt.key, r.match]), [["c", { start: 0, end: 3 }]]);
  assert.deepEqual(filterTimelinePrompts(prompts, "zzz"), []);
  const all = filterTimelinePrompts(prompts, "  ");
  assert.equal(all.length, prompts.length);
  assert.ok(all.every((row) => row.match === null));
});

test("formatPromptTime shows the time today, day and time within the last months, the date with its year before", () => {
  const now = new Date(2027, 0, 1, 15, 30).getTime();
  const today = formatPromptTime(new Date(2027, 0, 1, 9, 5).getTime(), now, "en-US");
  assert.match(today.label, /9:05\s?AM/);
  assert.match(today.title, /2027/);
  assert.match(today.title, /9:05\s?AM/);
  const other = formatPromptTime(new Date(2026, 11, 28, 22, 10).getTime(), now, "en-US");
  assert.match(other.label, /Dec 28/);
  assert.match(other.label, /10:10\s?PM/);
  assert.doesNotMatch(other.label, /2026/);
  assert.match(formatPromptTime(new Date(2025, 11, 28, 22, 10).getTime(), now, "en-US").label, /^Dec 28, 2025$/);
  assert.match(other.title, /2026/);
  assert.match(other.title, /10:10\s?PM/);
  assert.deepEqual(formatPromptTime(null, now), { label: "", title: "" });
});

test("sessionPromptRow maps a parsed user message to the wire row", () => {
  const row = sessionPromptRow("u1", { role: "user", content: "  ## Title\nbody" }, 1234);
  assert.deepEqual(row, { entryId: "u1", timestamp: 1234, preview: "Title body", hasImages: false });
  const images = sessionPromptRow("u2", { role: "user", content: [{ type: "text", text: "" }, { type: "image", data: "x" }] }, null);
  assert.deepEqual(images, { entryId: "u2", timestamp: null, preview: "", hasImages: true });
});
