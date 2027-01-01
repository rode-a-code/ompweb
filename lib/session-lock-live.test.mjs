import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

// Runtime session-lock behaviour in rpc-manager: inherited marks on identity changes and cross-session host tools.
const isolatedAgentDir = mkdtempSync(join(tmpdir(), "omp-web-session-lock-live-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
test.after(async () => {
  (await import("./hosts/hub.ts")).flushLinkSamples();
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(isolatedAgentDir, { recursive: true, force: true });
});

const { AgentSessionWrapper, subscribeHostToolCalls } = await import("./rpc-manager.ts");
const { localHost } = await import("./hosts/local-host.ts");
const lock = await import("./session-lock.ts");
const { lockViewFor, protectsSession } = await import("./session-lock-view.ts");

function snapshotSession(t, sendCommand, sessionId) {
  const frameListeners = new Set();
  const sentFrames = [];
  const wrapper = new AgentSessionWrapper({
    isAlive: true,
    onFrame(listener) { frameListeners.add(listener); return () => frameListeners.delete(listener); },
    async sendCommand(command, timeoutMs, onReply) {
      let result;
      try {
        result = await sendCommand(command, timeoutMs);
      } catch (error) {
        onReply?.(false);
        throw error;
      }
      onReply?.(true);
      return result;
    },
    sendFrame(frame) { sentFrames.push(frame); },
    dispose: async () => {},
  }, process.cwd(), null, false, sessionId, undefined, localHost);
  wrapper.start();
  t.after(() => wrapper.destroyAndWait());
  return { wrapper, sentFrames, emit: (event) => { for (const listener of frameListeners) listener(event); } };
}

test("branch, fork and new_session inherit a protected session's mark before the identity callback; switch_session does not", async (t) => {
  if (!lock.lockConfigured()) lock.setupPin("owner-inherit", "1234");
  const cases = [
    ["branch", { type: "fork", entryId: "u1" }, "branch", { cancelled: false, text: "forked" }],
    ["clone-fork", { type: "fork", clone: true }, "fork", { cancelled: false }],
    ["new_session", { type: "new_session" }, "new_session", { cancelled: false }],
  ];
  for (const [label, command, runnerCommand, response] of cases) {
    const from = `lock-inherit-${label}-from`;
    const to = `lock-inherit-${label}-to`;
    lock.setSessionProtected(from, true);
    let sessionId = from;
    const { wrapper } = snapshotSession(t, async (sent) => {
      if (sent.type === "get_state") return { sessionId, sessionFile: join(isolatedAgentDir, `${sessionId}.jsonl`), isStreaming: false, isCompacting: false };
      assert.equal(sent.type, runnerCommand, label);
      sessionId = to;
      return response;
    }, from);
    await wrapper.send({ type: "get_state" });
    const seen = [];
    wrapper.onIdentityChange((_oldId, newId) => { seen.push([newId, protectsSession(newId)]); });
    const result = await wrapper.send(command);
    assert.equal(result.cancelled, false, label);
    assert.deepEqual(seen, [[to, true]], `${label}: the new id is protected when the identity change is announced`);
    lock.setSessionProtected(from, false);
    lock.setSessionProtected(to, false);
  }

  const from = "lock-switch-from";
  const target = "lock-switch-target";
  lock.setSessionProtected(from, true);
  let sessionId = from;
  const { wrapper } = snapshotSession(t, async (sent) => {
    if (sent.type === "get_state") return { sessionId, sessionFile: join(isolatedAgentDir, `${sessionId}.jsonl`), isStreaming: false, isCompacting: false };
    sessionId = target;
    return { cancelled: false };
  }, from);
  await wrapper.send({ type: "get_state" });
  const seen = [];
  wrapper.onIdentityChange((_oldId, newId) => { seen.push([newId, protectsSession(newId)]); });
  await wrapper.send({ type: "switch_session", sessionPath: join(isolatedAgentDir, `${target}.jsonl`) });
  assert.deepEqual(seen, [[target, false]], "switch_session marks nothing");
  lock.setSessionProtected(from, false);
  lock.setSessionProtected(target, false);
});

test("cross-session host tool calls of a protected session reach only accepting listeners and are rejected when a lock leaves none", async (t) => {
  const sessionId = "lock-host-tool-source";
  lock.setSessionProtected(sessionId, true);
  if (!lock.lockConfigured()) lock.setupPin("owner-a", "1234");
  lock.unlockOwner("owner-a", "1234");
  lock.lockOwner("owner-b");
  const { wrapper, emit, sentFrames } = snapshotSession(t, async () => ({}), sessionId);
  globalThis.__ompSessions ??= new Map();
  globalThis.__ompSessions.set(sessionId, wrapper);
  t.after(() => {
    globalThis.__ompSessions.delete(sessionId);
    lock.setSessionProtected(sessionId, false);
    lock.unlockOwner("owner-a", "1234");
  });
  await wrapper.send({ type: "set_host_tools", tools: [{ name: "open_url" }] });

  const accepted = [];
  const acceptA = subscribeHostToolCalls((call) => accepted.push(call), (id) => !lockViewFor("owner-a")?.session(id));
  const acceptB = subscribeHostToolCalls((call) => accepted.push(call), (id) => !lockViewFor("owner-b")?.session(id));
  t.after(() => {
    acceptA();
    acceptB();
  });

  emit({ type: "host_tool_call", id: "locked-call", toolName: "open_url", arguments: { url: "https://example.test" } });
  assert.deepEqual(accepted.map((call) => call.id), ["locked-call"], "only the unlocked owner's listener received it");
  assert.deepEqual(sentFrames, [], "the call waits for its listener");

  lock.lockOwner("owner-a");
  await setImmediate();
  const result = sentFrames.find((frame) => frame.type === "host_tool_result" && frame.id === "locked-call");
  assert.ok(result, "the call is rejected once no listener accepts it");
  assert.equal(result.isError, true);
  assert.match(result.result.content[0].text, /web UI disconnected/);
});
