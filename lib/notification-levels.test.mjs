import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { linkLocalDaemon } from "./hosts/link-driver.test-helper.mjs";

const {
  effectiveLevel,
  levelAllows,
  levelSilences,
  parseNotificationLevels,
  withNotificationLevel,
  withNotificationLevelMoved,
  withNotificationLevelsForgotten,
  withWorkspaceNotificationLevel,
} = await import("./notification-levels.ts");
const {
  forgetNotificationLevels,
  loadNotificationLevels,
  moveNotificationLevel,
  setSessionNotificationLevel,
  setWorkspaceNotificationLevel,
} = await import("./notification-level-registry.ts");
const store = await import("./notification-level-store.ts");
const { publishSessionList, resetSessionListStoreForTests } = await import("./session-list-store.ts");
const levelsRoute = await import("../app/api/notification-levels/route.ts");
const listRoute = await import("../app/api/sessions/route.ts");
const sessionRoute = await import("../app/api/sessions/[id]/route.ts");
const archiveRoute = await import("../app/api/sessions/[id]/archive/route.ts");
const { invalidateSessionListCache } = await import("./session-reader.ts");
const { closeHostLink } = await import("./hosts/hub.ts");
const { workspaceMarkKeys } = await import("./workspace-mark.ts");

const EMPTY = { sessions: {}, workspaces: {} };

test("a damaged or foreign levels file yields no levels, and bad entries are dropped", () => {
  for (const raw of ["", "{not json", "null", "[1]", '{"sessions":{"a":"loud"}}', '{"workspaces":[]}']) {
    assert.deepEqual(parseNotificationLevels(raw), EMPTY, raw);
  }
  const parsed = parseNotificationLevels(JSON.stringify({
    sessions: { a: "off", b: "loud", c: 7, "": "all" },
    workspaces: { "host:proj": "attention", "pool:p:1": "all", bad: "quiet" },
  }));
  assert.deepEqual(parsed, { sessions: { a: "off" }, workspaces: { "host:proj": "attention", "pool:p:1": "all" } });
});

test("the effective level prefers the session (any of its ids) to its workspace keys", () => {
  const levels = {
    sessions: { new: "all", old: "attention" },
    workspaces: { grouped: "off", folder: "attention" },
  };
  assert.equal(effectiveLevel(levels, ["new", "old"], ["grouped"]), "all");
  assert.equal(effectiveLevel(levels, ["moved", "old"], ["grouped"]), "attention");
  assert.equal(effectiveLevel(levels, ["neither"], ["grouped", "folder"]), "off");
  assert.equal(effectiveLevel({ sessions: {}, workspaces: { folder: "attention" } }, ["x"], ["folder"]), "attention");
  assert.equal(effectiveLevel(levels, ["neither"], []), null);
  assert.equal(effectiveLevel(levels, ["neither"], ["grouped", "folder"]), "off");
  assert.equal(effectiveLevel(levels, ["neither"], "folder"), "attention");
});

test("levels narrow or widen the device types, and test/resetUsed/job ignore them", () => {
  const all = { completed: true, input: true, error: true, modelSwitch: true, resetUsed: true, job: true };
  const none = { completed: false, input: false, error: false, modelSwitch: false, resetUsed: false, job: false };
  // all: every type, whatever the device's types say
  for (const type of ["completed", "input", "error", "modelSwitch"]) assert.equal(levelAllows("all", type, none), true, type);
  // attention: input and error only, whatever the device's types say
  assert.equal(levelAllows("attention", "input", all), true);
  assert.equal(levelAllows("attention", "error", all), true);
  assert.equal(levelAllows("attention", "completed", all), false);
  assert.equal(levelAllows("attention", "modelSwitch", all), false);
  assert.equal(levelAllows("attention", "input", none), true);
  // off: nothing
  for (const type of ["completed", "input", "error", "modelSwitch"]) assert.equal(levelAllows("off", type, all), false, type);
  // default: the device's own types
  assert.equal(levelAllows(null, "completed", { ...all, completed: false }), false);
  assert.equal(levelAllows(null, "completed", all), true);
  // resetUsed and test ignore levels
  assert.equal(levelAllows("off", "resetUsed", all), true);
  assert.equal(levelAllows("attention", "resetUsed", all), true);
  assert.equal(levelAllows("off", "resetUsed", none), false);
  assert.equal(levelAllows("test", "test", none), true);
  // a job's own switch decides, whatever the level says
  assert.equal(levelAllows("off", "job", all), true);
  assert.equal(levelAllows("attention", "job", all), true);
  assert.equal(levelAllows("all", "job", none), false);
  assert.equal(levelAllows("off", "job", none), false);
  assert.equal(levelAllows(null, "job", { ...all, job: false }), false);
  assert.equal(levelAllows(null, "job", all), true);
});

test("a silenced event is read in the history while input and error under attention are not", () => {
  assert.equal(levelSilences("off", "completed"), true);
  assert.equal(levelSilences("off", "input"), true);
  assert.equal(levelSilences("attention", "completed"), true);
  assert.equal(levelSilences("attention", "modelSwitch"), true);
  assert.equal(levelSilences("attention", "input"), false);
  assert.equal(levelSilences("attention", "error"), false);
  assert.equal(levelSilences("all", "completed"), false);
  assert.equal(levelSilences(null, "completed"), false);
  assert.equal(levelSilences("off", "resetUsed"), false);
  assert.equal(levelSilences("off", "job"), false);
  assert.equal(levelSilences("attention", "job"), false);
});

test("set, forget, move and a workspace's keys keep the levels consistent", () => {
  let data = withNotificationLevel(EMPTY, "a", "off");
  assert.deepEqual(data.sessions, { a: "off" });
  assert.equal(withNotificationLevel(data, "a", "off"), data);
  data = withNotificationLevel(data, "b", "all");
  assert.deepEqual(withNotificationLevelMoved(data, "a", "c").sessions, { b: "all", c: "off" });
  assert.deepEqual(withNotificationLevelMoved(data, "a", "b").sessions, { b: "all" }, "the new id keeps its own level");
  assert.equal(withNotificationLevelMoved(data, "zzz", "c"), data);
  assert.deepEqual(withNotificationLevelsForgotten(data, ["a", "zzz"]).sessions, { b: "all" });
  assert.equal(withNotificationLevelsForgotten(data, ["zzz"]), data);
  assert.deepEqual(withNotificationLevel(data, "a", null).sessions, { b: "all" });

  // Setting a workspace stores under its first key and clears the others.
  let spaces = withWorkspaceNotificationLevel(EMPTY, ["pool:p:1", "host:clone"], "off");
  assert.deepEqual(spaces.workspaces, { "pool:p:1": "off" });
  assert.equal(withWorkspaceNotificationLevel(spaces, ["pool:p:1", "host:clone"], "off"), spaces);
  spaces = withWorkspaceNotificationLevel(spaces, ["host:clone", "pool:p:1"], "attention");
  assert.deepEqual(spaces.workspaces, { "host:clone": "attention" }, "the new first key wins and the old one is cleared");
  assert.deepEqual(withWorkspaceNotificationLevel(spaces, ["host:clone", "pool:p:1"], null).workspaces, {});
  assert.equal(withWorkspaceNotificationLevel(EMPTY, ["k"], null), EMPTY);
  assert.equal(withWorkspaceNotificationLevel(spaces, [], "off"), spaces);
});

test("PATCH sets and clears a session or a workspace's level and answers all levels", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-notification-levels-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const patch = (body) => levelsRoute.PATCH(new Request("http://localhost/api/notification-levels", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }));
  try {
    assert.deepEqual(loadNotificationLevels(), EMPTY);
    let response = await patch({ sessionId: "a", level: "off" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { sessions: { a: "off" }, workspaces: {} });

    response = await patch({ workspaces: ["k1", "k2"], level: "attention" });
    assert.deepEqual(await response.json(), { sessions: { a: "off" }, workspaces: { k1: "attention" } });
    response = await patch({ workspaces: ["k1", "k2"], level: "all" });
    assert.deepEqual(await response.json(), { sessions: { a: "off" }, workspaces: { k1: "all" } });
    response = await patch({ workspaces: ["k2", "k1"], level: "off" });
    assert.deepEqual(await response.json(), { sessions: { a: "off" }, workspaces: { k2: "off" } });
    response = await patch({ workspaces: ["k1", "k2"], level: null });
    assert.deepEqual(await response.json(), { sessions: { a: "off" }, workspaces: {} });
    response = await patch({ sessionId: "a", level: null });
    assert.deepEqual(await response.json(), EMPTY);

    const file = join(agentDir, "omp-web", "notification-levels.json");
    assert.equal(existsSync(file), true);
    for (const body of [
      "{bad", {}, { sessionId: "a" }, { sessionId: "a", level: "loud" }, { sessionId: "a", workspaces: ["k"], level: "off" },
      { sessionId: "", level: "off" }, { sessionId: 4, level: "off" }, { workspaces: [], level: "off" },
      { workspaces: ["k", 2], level: "off" }, { workspaces: "k", level: "off" }, { sessionId: "a", level: "off", pad: "x".repeat(5000) },
    ]) {
      response = await patch(body);
      assert.ok(response.status === 400 || response.status === 413, JSON.stringify(body).slice(0, 60));
    }
    assert.deepEqual(loadNotificationLevels(), EMPTY, "invalid requests change nothing");
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("another version's fields survive a write; a file this one cannot read in full is left alone", () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-notification-levels-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const file = join(agentDir, "omp-web", "notification-levels.json");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 2, order: "manual", sessions: { a: "off" }, workspaces: { k: "all" } }));
    setSessionNotificationLevel("b", "attention");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { version: 2, order: "manual", sessions: { a: "off", b: "attention" }, workspaces: { k: "all" } });

    moveNotificationLevel("b", "c");
    forgetNotificationLevels(["a"]);
    assert.deepEqual(loadNotificationLevels().sessions, { c: "attention" });

    for (const raw of ["{not json", "[]", JSON.stringify({ sessions: { a: 4 } }), JSON.stringify({ workspaces: { k: ["off"] } })]) {
      writeFileSync(file, raw);
      assert.throws(() => setSessionNotificationLevel("a", "off"));
      assert.throws(() => setWorkspaceNotificationLevel(["k"], "off"));
      assert.equal(readFileSync(file, "utf8"), raw);
    }
    // Best-effort moves and forgets never throw on a damaged file.
    writeFileSync(file, "{not json");
    assert.doesNotThrow(() => moveNotificationLevel("a", "b"));
    assert.doesNotThrow(() => forgetNotificationLevels(["a"]));
    assert.equal(readFileSync(file, "utf8"), "{not json");
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("the browser store shows changes at once, sends them in order and takes them back when refused", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-notification-levels-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const realFetch = globalThis.fetch;
  const writes = [];
  let release;
  let refuse = false;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    writes.push([url, body]);
    if (refuse) return new Response("{}", { status: 500 });
    if (body.sessionId === "slow" && !release) await new Promise((resolve) => { release = resolve; });
    return levelsRoute.PATCH(new Request(new URL(url, "http://localhost"), init));
  };
  try {
    store.resetNotificationLevelStoreForTests();
    const slow = store.setSessionNotificationLevel("slow", "off");
    const fast = store.setSessionNotificationLevel("fast", "all");
    assert.deepEqual(store.readNotificationLevels().sessions, { slow: "off", fast: "all" }, "shown at once");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(writes.map(([, body]) => body), [{ sessionId: "slow", level: "off" }], "writes run one at a time");
    release();
    assert.deepEqual(await Promise.all([slow, fast]), [true, true]);
    assert.deepEqual(writes.map(([, body]) => body), [{ sessionId: "slow", level: "off" }, { sessionId: "fast", level: "all" }]);
    assert.deepEqual(store.readNotificationLevels(), loadNotificationLevels());

    refuse = true;
    assert.equal(await store.setSessionNotificationLevel("slow", null), false);
    assert.deepEqual(store.readNotificationLevels().sessions, { slow: "off", fast: "all" }, "the refused change is taken back");
  } finally {
    globalThis.fetch = realFetch;
    store.resetNotificationLevelStoreForTests();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("session lookup reads the session, then its list entry's workspace, then the fallback place", () => {
  store.resetNotificationLevelStoreForTests();
  resetSessionListStoreForTests();
  const place = { hostId: "local", cwd: "C:/example/proj" };
  const keys = workspaceMarkKeys(place);
  const levels = {
    sessions: { own: "attention" },
    workspaces: { [keys[0]]: "off" },
  };
  store.publishServerNotificationLevels(levels, store.notificationLevelsRevision());
  assert.equal(store.notificationLevelForSession("own", place), "attention");
  assert.equal(store.notificationLevelForSession("other", place), "off");
  assert.equal(store.notificationLevelForSession("other", { hostId: "local", cwd: "C:/example/elsewhere" }), null);
  assert.equal(store.notificationLevelForSession(null, place), "off");

  const listed = { id: "fresh", path: "C:/example/other/fresh.jsonl", cwd: "C:/example/other", hostId: "local", created: "2026-01-01", modified: "2026-01-01", messageCount: 1, firstMessage: "hi" };
  publishSessionList({ sessions: [listed], source: "live" });
  assert.equal(store.notificationLevelForSession("fresh", place), null, "the list entry's workspace wins over the fallback");
  store.resetNotificationLevelStoreForTests();
  resetSessionListStoreForTests();
});

// ------------------------------------------------------------------ server list, delete and archive

/** A throwaway agent dir holding the given sessions. */
async function withSessions(ids, run) {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-notification-levels-"));
  const projectDir = join(agentDir, "sessions", "-project");
  mkdirSync(projectDir, { recursive: true });
  const cwd = join(tmpdir(), "omp-web-missing-project");
  for (const [index, id] of ids.entries()) {
    const timestamp = `2026-01-0${index + 1}T00:00:00.000Z`;
    writeFileSync(join(projectDir, `${timestamp.replaceAll(":", "-")}_${id}.jsonl`), [
      JSON.stringify({ type: "session", version: 3, id, cwd, timestamp }),
      JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: "hello" } }),
    ].join("\n") + "\n");
  }
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  invalidateSessionListCache();
  globalThis.__ompHostLists = undefined;
  await linkLocalDaemon();
  try {
    await run({ file: join(agentDir, "omp-web", "notification-levels.json") });
  } finally {
    closeHostLink("local");
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    invalidateSessionListCache();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

const KEEP = "0a000000-0000-4000-8000-00000000000a";
const DOOMED = "0a000000-0000-4000-8000-00000000000b";
const SHELVED = "0a000000-0000-4000-8000-00000000000c";
const GONE_ID = "0a000000-0000-4000-8000-0000000000ff";

const patchLevels = (body) => levelsRoute.PATCH(new Request("http://localhost/api/notification-levels", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
const list = async () => (await listRoute.GET(new Request("http://localhost/api/sessions"))).json();

test("GET /api/sessions carries notification levels of listed sessions only, and delete/archive forget them", async () => {
  await withSessions([KEEP, DOOMED, SHELVED], async ({ file }) => {
    await patchLevels({ sessionId: KEEP, level: "off" });
    await patchLevels({ sessionId: DOOMED, level: "all" });
    await patchLevels({ sessionId: SHELVED, level: "attention" });
    await patchLevels({ sessionId: GONE_ID, level: "off" });
    await patchLevels({ workspaces: ["host:proj", "C:/proj"], level: "attention" });
    const body = await list();
    assert.deepEqual(body.notificationLevels, {
      sessions: { [KEEP]: "off", [DOOMED]: "all", [SHELVED]: "attention" },
      workspaces: { "host:proj": "attention" },
    });

    assert.equal((await sessionRoute.DELETE(new Request(`http://localhost/api/sessions/${DOOMED}`), { params: Promise.resolve({ id: DOOMED }) })).status, 200);
    assert.equal((await archiveRoute.POST(new Request(`http://localhost/api/sessions/${SHELVED}/archive`, { method: "POST" }), { params: Promise.resolve({ id: SHELVED }) })).status, 200);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).sessions, { [KEEP]: "off", [GONE_ID]: "off" });
  });
});
