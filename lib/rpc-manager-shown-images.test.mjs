import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Isolate the agent dir: settings, notifications and the outbox are file-backed.
const isolatedAgentDir = mkdtempSync(join(tmpdir(), "omp-rpc-shown-images-"));
process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
const { AgentSessionWrapper, startRpcSession } = await import("./rpc-manager.ts");
const { SHOW_IMAGE_TOOL, SHOW_IMAGE_TOOL_DEFINITION } = await import("./shown-images.ts");
const { closeNotificationStore } = await import("./notification-store.ts");
const { closeOutboxStore } = await import("./message-outbox.ts");
const { SharedRequests } = await import("./hosts/shared-requests.ts");
test.after(async () => {
  (await import("./hosts/hub.ts")).flushLinkSamples();
  closeNotificationStore();
  closeOutboxStore();
  rmSync(isolatedAgentDir, { recursive: true, force: true });
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const settingsPath = join(isolatedAgentDir, "omp-web-settings.json");

function writeSettings(value) {
  globalThis.__ompWebSettingsCache = undefined;
  writeFileSync(settingsPath, JSON.stringify(value));
}
test.after(() => {
  globalThis.__ompWebSettingsCache = undefined;
  try { rmSync(settingsPath); } catch { /* already gone */ }
});

function makeHost({ bytes = PNG, open } = {}) {
  const calls = { open: [], chunks: [], closed: [] };
  const workspaceOps = {
    async resolveLocalFile() { return { ok: true, value: { path: "/work/local/a.png" } }; },
    async openFile(input) {
      calls.open.push(input);
      if (open) return open(input);
      return { ok: true, value: { id: "read-1", info: { path: "", name: "a.png", size: bytes.length, mtimeMs: 0, isDirectory: false, language: "", mime: "image/png", previewKind: null } } };
    },
    async readFileChunk(id, offset, length) {
      calls.chunks.push({ id, offset, length });
      return { ok: true, value: bytes.subarray(offset, Math.min(bytes.length, offset + length)) };
    },
    async closeFile(id) {
      calls.closed.push(id);
      return { ok: true, value: null };
    },
  };
  return {
    calls,
    host: {
      id: "local",
      label: "This machine",
      status: () => "online",
      onStatus: () => () => {},
      workspaceOps,
      sessionFileExists: async () => false,
      invalidateSessionLists() {},
      autoApproveExtension: () => false,
    },
  };
}

function makeWrapper(t, { sendCommand = async () => ({}), host } = {}) {
  const listeners = new Set();
  const sentFrames = [];
  const commands = [];
  const wrapper = new AgentSessionWrapper({
    isAlive: true,
    onFrame(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async sendCommand(command, timeoutMs, onReply) {
      commands.push(command);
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
  }, "/work", null, false, SESSION_ID, 0, host ?? makeHost().host);
  wrapper.start();
  t.after(() => wrapper.destroyAndWait());
  return {
    wrapper,
    sentFrames,
    commands,
    emit: (event) => { for (const listener of listeners) listener(event); },
  };
}

async function waitFor(check, message = "condition") {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${message}`);
}

function readCommand(line) {
  const { t, op, args, ...rest } = JSON.parse(line);
  return t === "cmd" ? { ...args, ...rest, type: op } : { ...rest, type: t };
}

function ompLine(frame) {
  if (frame.type === "ready") return JSON.stringify({ t: "hello", proto: 1 });
  if (frame.type === "response") {
    return JSON.stringify(frame.success === false
      ? { t: "res", id: frame.id, ok: false, error: frame.error }
      : { t: "res", id: frame.id, ok: true, data: frame.data });
  }
  return JSON.stringify({ t: "event", event: frame });
}

test("set_host_tools always merges the server show_image definition, even with Agent tools off", async (t) => {
  writeSettings({ agentToolsEnabled: false, agentEnv: {} });
  const { wrapper, commands } = makeWrapper(t);
  const browserTools = [{ name: "open_url", description: "Open a URL in the user's browser.", parameters: { type: "object", properties: { url: { type: "string" } } } }];
  await wrapper.send({ type: "set_host_tools", tools: browserTools });
  const registration = commands.find((command) => command.type === "set_host_tools");
  assert.ok(registration, "set_host_tools reached the child");
  assert.deepEqual(registration.tools.map((tool) => tool.name), ["open_url", SHOW_IMAGE_TOOL]);
  assert.deepEqual(registration.tools.find((tool) => tool.name === SHOW_IMAGE_TOOL), SHOW_IMAGE_TOOL_DEFINITION);
  assert.equal(registration.tools.some((tool) => tool.name === "list_sessions"), false, "the Agent tools gate stays off");
  assert.deepEqual(wrapper.registeredHostTools.map((tool) => tool.name), ["open_url"], "only browser tools are retained");

  // A browser that tries to register its own show_image cannot replace the server definition, and it stays singular.
  commands.length = 0;
  await wrapper.send({
    type: "set_host_tools",
    tools: [...browserTools, { name: SHOW_IMAGE_TOOL, description: "spoofed", parameters: { type: "object" } }],
  });
  const second = commands.find((command) => command.type === "set_host_tools");
  assert.equal(second.tools.filter((tool) => tool.name === SHOW_IMAGE_TOOL).length, 1);
  assert.equal(second.tools.find((tool) => tool.name === SHOW_IMAGE_TOOL).description, SHOW_IMAGE_TOOL_DEFINITION.description);
  assert.deepEqual(wrapper.registeredHostTools.map((tool) => tool.name), ["open_url"]);
});

test("show_image is answered by the server with the image content block and works with Agent tools off", async (t) => {
  writeSettings({ agentToolsEnabled: false, agentEnv: {} });
  const { host, calls } = makeHost();
  const { wrapper, sentFrames, emit } = makeWrapper(t, { host });
  const browserEvents = [];
  wrapper.onEvent((event) => browserEvents.push(event));

  emit({ type: "host_tool_call", id: "img-1", toolName: SHOW_IMAGE_TOOL, arguments: { path: "shots/a.png", caption: "The chart" } });
  await waitFor(() => sentFrames.some((frame) => frame.type === "host_tool_result" && frame.id === "img-1"), "show_image result");
  const frame = sentFrames.find((candidate) => candidate.type === "host_tool_result" && candidate.id === "img-1");
  assert.equal(frame.isError, undefined);
  assert.equal(frame.result.content.length, 2);
  assert.equal(frame.result.content[0].type, "text");
  assert.equal(frame.result.content[0].text, "Shown to the user: a.png (1x1)");
  assert.deepEqual(frame.result.content[1], { type: "image", data: PNG.toString("base64"), mimeType: "image/png" });
  assert.equal(frame.result.details.caption, "The chart");
  assert.equal(browserEvents.some((event) => event.type === "host_tool_call"), false, "the browser never sees the call");
  assert.deepEqual(calls.closed, ["read-1"]);
});

test("show_image carries one caption per image into the result details for live snapshots", async (t) => {
  writeSettings({ agentToolsEnabled: false, agentEnv: {} });
  const { emit, sentFrames } = makeWrapper(t);
  emit({ type: "host_tool_call", id: "img-captions", toolName: SHOW_IMAGE_TOOL, arguments: { paths: ["shots/a.png", "shots/b.png"], captions: [" First ", ""], caption: "Both" } });
  await waitFor(() => sentFrames.some((frame) => frame.type === "host_tool_result" && frame.id === "img-captions"), "show_image result");
  const { details, content } = sentFrames.find((frame) => frame.id === "img-captions").result;
  assert.deepEqual(details.captions, ["First", ""]);
  assert.equal(details.caption, "Both");
  assert.equal(details.images.length, 2);
  assert.equal(content.filter((block) => block.type === "image").length, 2);
});

test("a repeated show_image call (restart replay) is answered again instead of being suppressed", async (t) => {
  writeSettings({ agentToolsEnabled: false, agentEnv: {} });
  const { emit, sentFrames } = makeWrapper(t);
  const call = { type: "host_tool_call", id: "img-replay", toolName: SHOW_IMAGE_TOOL, arguments: { path: "shots/a.png" } };
  emit(call);
  await waitFor(() => sentFrames.length === 1, "first result");
  emit(call);
  await waitFor(() => sentFrames.length === 2, "second result");
  assert.equal(sentFrames[0].result.content[0].text, sentFrames[1].result.content[0].text);
  assert.equal(sentFrames[1].result.content[1].type, "image");
});

test("show_image reports file errors to the agent as an error result", async (t) => {
  writeSettings({ agentToolsEnabled: false, agentEnv: {} });
  const { host } = makeHost({ open: async () => ({ ok: false, status: 404, code: "file_not_found", error: "Not found" }) });
  const { emit, sentFrames } = makeWrapper(t, { host });
  emit({ type: "host_tool_call", id: "img-missing", toolName: SHOW_IMAGE_TOOL, arguments: { path: "shots/missing.png" } });
  await waitFor(() => sentFrames.length === 1, "error result");
  assert.equal(sentFrames[0].isError, true);
  assert.match(sentFrames[0].result.content[0].text, /Image file not found: shots\/missing\.png/);
  assert.equal(sentFrames[0].result.content.length, 1);
});

test("a show_image name clash retries the registration without show_image instead of dropping every host tool", async (t) => {
  writeSettings({ agentToolsEnabled: false, agentEnv: {} });
  const conflict = new Error('RPC host tool "show_image" conflicts with an existing tool');
  const { wrapper, commands } = makeWrapper(t, {
    sendCommand: async (command) => {
      if (command.type === "set_host_tools" && command.tools.some((tool) => tool.name === SHOW_IMAGE_TOOL)) throw conflict;
      return {};
    },
  });
  await wrapper.send({
    type: "set_host_tools",
    tools: [{ name: "open_url", description: "Open a URL", parameters: { type: "object" } }],
  });
  const registrations = commands.filter((command) => command.type === "set_host_tools");
  assert.equal(registrations.length, 2, "the first registration was refused, the retry succeeded");
  assert.deepEqual(registrations[0].tools.map((tool) => tool.name), ["open_url", SHOW_IMAGE_TOOL]);
  assert.deepEqual(registrations[1].tools.map((tool) => tool.name), ["open_url"]);
  assert.deepEqual([...wrapper.hostToolNames], ["open_url"]);
  assert.deepEqual(wrapper.registeredHostTools.map((tool) => tool.name), ["open_url"]);
});

test("a shared channel retries host-tool registration without a conflicting show_image and remembers it", () => {
  const writes = [];
  const shared = new SharedRequests({
    members: () => ["a"],
    isUp: () => true,
    deliver: () => {},
    write: (op, args, onReply, onError) => {
      writes.push({ op, tools: args.tools });
      if (op === "set_host_tools" && args.tools.some((tool) => tool.name === SHOW_IMAGE_TOOL)) {
        onError?.(new Error('RPC host tool "show_image" conflicts with an existing tool'));
      } else {
        onReply?.();
      }
    },
  });
  shared.setTools("a", [
    { name: "open_url", description: "Open" },
    { name: SHOW_IMAGE_TOOL, description: "Show" },
  ], []);
  const toolWrites = writes.filter((write) => write.op === "set_host_tools");
  assert.equal(toolWrites.length, 2);
  assert.deepEqual(toolWrites[0].tools.map((tool) => tool.name), ["open_url", SHOW_IMAGE_TOOL]);
  assert.deepEqual(toolWrites[1].tools.map((tool) => tool.name), ["open_url"]);
  shared.setTools("a", [
    { name: "open_url", description: "Open" },
    { name: SHOW_IMAGE_TOOL, description: "Show" },
    { name: "notify", description: "Notify" },
  ], []);
  assert.deepEqual(writes.at(-1).tools.map((tool) => tool.name), ["notify", "open_url"], "the conflicting name stays out");
});

test("a session started without a browser tab registers show_image at startup", async (t) => {
  writeSettings({ agentToolsEnabled: false, agentEnv: {} });
  const { host } = makeHost();
  const commands = [];
  const state = { sessionId: SESSION_ID, sessionFile: "", isStreaming: false, isCompacting: false };
  host.spawnRpc = async (request) => {
    const listeners = new Set();
    const transport = {
      write(line, callback) {
        const raw = JSON.parse(line);
        if (raw.t === "cmd") {
          const command = readCommand(line);
          commands.push(command);
          const data = command.type === "get_state" ? state : {};
          queueMicrotask(() => {
            for (const listener of listeners) listener(ompLine({ type: "response", id: command.id, command: command.type, success: true, data }));
          });
        }
        callback(null);
      },
      onLine(listener) {
        listeners.add(listener);
        queueMicrotask(() => listener(ompLine({ type: "ready" })));
      },
      onStderr() {},
      onExit(listener) { this.exit = listener; },
      endInput() { queueMicrotask(() => this.exit?.(0, null)); },
      killTree() { queueMicrotask(() => this.exit?.(null, "SIGTERM")); },
    };
    return { transport, cwd: request.cwd, fellBack: false, launchAdvisor: false };
  };
  const { session } = await startRpcSession("", "", "/work", undefined, false, null, undefined, host);
  t.after(() => session.destroyAndWait());
  const registration = commands.find((command) => command.type === "set_host_tools");
  assert.ok(registration, "startup registered host tools without a tab");
  assert.ok(registration.tools.some((tool) => tool.name === SHOW_IMAGE_TOOL));
  assert.equal(registration.tools.some((tool) => tool.name === "list_sessions"), false);
});
