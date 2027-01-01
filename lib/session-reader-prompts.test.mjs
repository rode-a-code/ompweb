import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { buildSessionContext, getSessionPrompts } = await import("./session-reader.ts");

const USAGE_RESET = "Your usage limit has reset. Continue the task from where you stopped.";

function writeSession(dir, name, entries) {
  const file = join(dir, name);
  const lines = [JSON.stringify({ type: "session", version: 3, id: name.replace(/\W/g, "-"), cwd: dir, timestamp: "2026-01-01T00:00:00.000Z" })];
  for (const entry of entries) lines.push(JSON.stringify(entry));
  writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

function user(id, parentId, content, messageExtra = {}, timestamp = "2026-01-01T00:00:01.000Z") {
  return { type: "message", id, parentId, timestamp, message: { role: "user", content, ...messageExtra } };
}

function sessionOrigin() {
  return {
    v: 1,
    kind: "session",
    sentAt: "2026-01-01T00:00:02.000Z",
    session: { id: "other", name: "Other", hostId: "local", hostLabel: "This machine", tool: "send_to_session", delivery: "prompt" },
  };
}

test("session prompts are the branch's own prompts, oldest first, including pre-compaction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-prompts-"));
  try {
    const origin = sessionOrigin();
    const entries = [
      user("u1", null, "first prompt"),
      { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", provider: "p", model: "m", content: [{ type: "text", text: "reply" }] } },
      { type: "custom", id: "j2", parentId: "a1", timestamp: "2026-01-01T00:00:02.500Z", customType: "client-message-entry", data: { clientMessageId: "cid-2", entryId: "u2", origin } },
      user("u2", "j2", "[Message from omp-web session Other] body", { origin }, "2026-01-01T00:00:02.600Z"),
      user("u3", "u2", "agent brief", { attribution: "agent" }, "2026-01-01T00:00:03.000Z"),
      user("u4", "u3", USAGE_RESET, {}, "2026-01-01T00:00:04.000Z"),
      user("u5", "u4", "<system-notice>\nContinue.", {}, "2026-01-01T00:00:05.000Z"),
      user("u6", "u5", [{ type: "text", text: "" }, { type: "image", data: "x", mimeType: "image/png" }], {}, "2026-01-01T00:00:06.000Z"),
      user("u7", "u6", "steer me", { steering: true, attribution: "user", timestamp: 1798000000000 }, "2026-01-01T00:00:07.000Z"),
      { type: "branch_summary", id: "bs", parentId: "u7", timestamp: "2026-01-01T00:00:07.500Z", summary: "branch digest" },
      { type: "compaction", id: "cmp", parentId: "bs", timestamp: "2026-01-01T00:00:08.000Z", summary: "compacted", firstKeptEntryId: "u6", tokensBefore: 10 },
      { type: "message", id: "a2", parentId: "cmp", timestamp: "2026-01-01T00:00:09.000Z", message: { role: "assistant", provider: "p", model: "m", content: [{ type: "text", text: "after" }] } },
    ];
    const file = writeSession(dir, "main.jsonl", entries);

    const prompts = getSessionPrompts(file);
    assert.deepEqual(prompts, [
      { entryId: "u1", timestamp: Date.parse("2026-01-01T00:00:01.000Z"), preview: "first prompt", hasImages: false },
      { entryId: "u6", timestamp: Date.parse("2026-01-01T00:00:06.000Z"), preview: "", hasImages: true },
      { entryId: "u7", timestamp: 1798000000000, preview: "steer me", hasImages: false },
    ]);

    const branchEntries = [...entries, user("b1", "a1", "other branch prompt", {}, "2026-01-01T00:00:10.000Z")];
    const branchFile = writeSession(dir, "branch.jsonl", branchEntries);
    assert.deepEqual(getSessionPrompts(branchFile, "b1").map((p) => [p.entryId, p.preview]), [["u1", "first prompt"], ["b1", "other branch prompt"]]);
    assert.deepEqual(getSessionPrompts(branchFile, "u2").map((p) => p.entryId), ["u1"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session prompts include displayed skill prompts but not hidden or agent-attributed ones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-prompts-skill-"));
  try {
    const skill = (id, parentId, timestamp, extra = {}) => ({
      type: "custom_message",
      id,
      parentId,
      timestamp,
      customType: "skill-prompt",
      display: true,
      attribution: "user",
      content: "<skill>Expanded instructions</skill>\nUser: do it",
      details: { name: "demo", args: "do it", prompt: "/skill:demo do it" },
      ...extra,
    });
    const entries = [
      user("u1", null, "first prompt"),
      skill("s1", "u1", "2026-01-01T00:00:02.000Z"),
      skill("s2", "s1", "2026-01-01T00:00:03.000Z", { details: { prompt: "/skill:plain" }, content: "expanded plain" }),
      skill("s3", "s2", "2026-01-01T00:00:04.000Z", { attribution: "agent" }),
      skill("s4", "s3", "2026-01-01T00:00:05.000Z", { display: false }),
      {
        type: "custom_message", id: "c5", parentId: "s4", timestamp: "2026-01-01T00:00:06.000Z",
        customType: "note", display: true, attribution: "user", content: "not a prompt",
      },
      { type: "message", id: "a1", parentId: "c5", timestamp: "2026-01-01T00:00:07.000Z", message: { role: "assistant", provider: "p", model: "m", content: [{ type: "text", text: "reply" }] } },
    ];
    const file = writeSession(dir, "skill.jsonl", entries);

    assert.deepEqual(getSessionPrompts(file), [
      { entryId: "u1", timestamp: Date.parse("2026-01-01T00:00:01.000Z"), preview: "first prompt", hasImages: false },
      { entryId: "s1", timestamp: Date.parse("2026-01-01T00:00:02.000Z"), preview: "/skill:demo do it", hasImages: false },
      { entryId: "s2", timestamp: Date.parse("2026-01-01T00:00:03.000Z"), preview: "/skill:plain", hasImages: false },
    ]);

    // The browser's loaded messages carry the attribution the merge rule needs.
    const context = buildSessionContext(entries);
    assert.equal(context.messages.find((message) => message.role === "custom" && message.customType === "skill-prompt")?.attribution, "user");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session prompts pick up appended prompts without re-reading the whole file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-prompts-append-"));
  try {
    const file = writeSession(dir, "append.jsonl", [
      user("u1", null, "first"),
      { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", provider: "p", model: "m", content: [{ type: "text", text: "reply" }] } },
    ]);
    assert.deepEqual(getSessionPrompts(file).map((p) => p.preview), ["first"]);
    appendFileSync(file, `${JSON.stringify(user("u2", "a1", "second", {}, "2026-01-01T00:00:03.000Z"))}\n`);
    assert.deepEqual(getSessionPrompts(file).map((p) => p.preview), ["first", "second"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
