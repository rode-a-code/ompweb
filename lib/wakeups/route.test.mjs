import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const wakeupsRoute = await import("../../app/api/sessions/[id]/wakeups/route.ts");
const sessionsListRoute = await import("../../app/api/sessions/route.ts");
const sessionRoute = await import("../../app/api/sessions/[id]/route.ts");
const sessionArchiveRoute = await import("../../app/api/sessions/[id]/archive/route.ts");
const { invalidateSessionListCache } = await import("../session-reader.ts");
const { closeHostLink, flushLinkSamples } = await import("../hosts/hub.ts");
const { linkLocalDaemon } = await import("../hosts/link-driver.test-helper.mjs");
const { closeWakeupStore, listPendingWakeups, addWakeup, claimWakeup } = await import("./store.ts");

const T0 = new Date(2026, 11, 30, 19, 31, 0).getTime();
const ID = "0a000000-0000-4000-8000-0000000000a1";
const OTHER = "0a000000-0000-4000-8000-0000000000a2";
const storePath = (agentDir) => join(agentDir, "omp-web", "wakeups.sqlite");

/** A throwaway agent dir with two sessions and Agent tools on; `daemonOps` null: no daemon links. */
async function withAgentDir(run, settings = { agentToolsEnabled: true }) {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-wakeups-route-"));
  const projectDir = join(agentDir, "sessions", "-project");
  mkdirSync(projectDir, { recursive: true });
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  writeFileSync(join(agentDir, "omp-web-settings.json"), JSON.stringify(settings), "utf8");
  invalidateSessionListCache();
  globalThis.__ompHostLists = undefined;
  closeWakeupStore();
  await linkLocalDaemon({});
  for (const [name, id] of [["2026-12-30_a.jsonl", ID], ["2026-12-30_b.jsonl", OTHER]]) {
    writeFileSync(join(projectDir, name), `${JSON.stringify({ type: "session", version: 3, id, cwd: projectDir, timestamp: "2026-12-30T18:31:00.000Z" })}\n`);
  }
  try {
    await run({ agentDir, projectDir, setSettings: (value) => writeFileSync(join(agentDir, "omp-web-settings.json"), JSON.stringify(value), "utf8") });
  } finally {
    flushLinkSamples();
    closeHostLink("local");
    closeWakeupStore();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    invalidateSessionListCache();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

const list = async (query = "") => {
  const response = await sessionsListRoute.GET(new Request(`http://localhost/api/sessions${query}`));
  assert.equal(response.status, 200);
  return response.json();
};
const post = async (id, body, init = {}) => wakeupsRoute.POST(new Request(`http://localhost/api/sessions/${id}/wakeups`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), ...init }), { params: Promise.resolve({ id }) });
const add = (sessionId, dueAt, requestId) => addWakeup({ sessionId, requestId, dueAt, note: `note ${requestId}`, advisor: false, now: T0 }).wakeup;

test("GET /api/sessions attaches each session's pending wake-ups, soonest first, on copies; without any, nothing changes", async () => {
  await withAgentDir(async ({ agentDir }) => {
    const plain = await list();
    assert.equal(existsSync(storePath(agentDir)), false, "listing creates no store");
    assert.ok(plain.sessions.every((session) => !("wakeups" in session)));
    assert.equal("wakeupsPaused" in plain, false);
    const later = add(ID, T0 + 3 * 60_000, "later");
    const sooner = add(ID, T0 + 60_000, "sooner");
    const first = await list();
    const row = first.sessions.find((session) => session.id === ID);
    assert.deepEqual(row.wakeups, [
      { id: sooner.id, dueAt: T0 + 60_000, createdAt: T0, note: "note sooner" },
      { id: later.id, dueAt: T0 + 3 * 60_000, createdAt: T0, note: "note later" },
    ]);
    assert.ok(!("wakeups" in first.sessions.find((session) => session.id === OTHER)), "left out when empty");
    assert.equal("wakeupsPaused" in first, false);
    const again = await list();
    assert.ok(!("wakeups" in again.sessions.find((session) => session.id === OTHER)), "rows without wake-ups are passed on as they are");
    assert.ok(plain.sessions.every((session) => !("wakeups" in session)), "the rows listed before are not changed in place");
    const one = await list(`?id=${ID}`);
    assert.deepEqual(one.sessions.map((session) => session.id), [ID]);
    assert.deepEqual(one.sessions[0].wakeups, row.wakeups);
    assert.equal("wakeupsPaused" in one, false);
  });
});

test("GET /api/sessions says wakeupsPaused while Agent tools is off, and survives an unreadable store", async (t) => {
  await withAgentDir(async ({ setSettings }) => {
    add(ID, T0 + 60_000, "kept");
    setSettings({ agentToolsEnabled: false });
    for (const body of [await list(), await list(`?id=${ID}`)]) {
      assert.equal(body.wakeupsPaused, true);
      assert.equal(body.sessions.find((session) => session.id === ID).wakeups.length, 1, "the rows stay visible while nothing is sent");
    }
  });
  await withAgentDir(async ({ agentDir }) => {
    const warned = [];
    const warn = console.warn;
    console.warn = (line) => warned.push(String(line));
    t.after(() => { console.warn = warn; });
    mkdirSync(join(agentDir, "omp-web"), { recursive: true });
    mkdirSync(storePath(agentDir));
    const body = await list();
    assert.equal(body.sessions.length, 2, "the list still answers");
    assert.ok(body.sessions.every((session) => !("wakeups" in session)));
    await list();
    assert.equal(warned.filter((line) => line.includes("wake-ups could not be read")).length, 1, "logged once");
  });
});

test("POST wakeups: cancel and now act on the session's row and answer what is still pending", async () => {
  await withAgentDir(async () => {
    const first = add(ID, T0 + 60_000, "first");
    const second = add(ID, T0 + 2 * 60_000, "second");
    add(OTHER, T0 + 60_000, "other");
    const cancelled = await post(ID, { id: first.id, action: "cancel" });
    assert.equal(cancelled.status, 200);
    assert.deepEqual(await cancelled.json(), { wakeups: [{ id: second.id, dueAt: T0 + 2 * 60_000, createdAt: T0, note: "note second" }] });
    const now = await post(ID, { id: second.id, action: "now" });
    assert.equal(now.status, 200);
    assert.equal(listPendingWakeups(ID)[0].early, true);
    assert.equal(listPendingWakeups(ID)[0].dueAt, T0 + 2 * 60_000, "the planned time stays");
    assert.equal(listPendingWakeups(OTHER).length, 1, "another session is untouched");
    const before = add(ID, T0 + 60_000, "third");
    const moved = await post(ID, { id: before.id, action: "cancel" });
    assert.deepEqual((await moved.json()).wakeups.map((wakeup) => wakeup.id), [second.id]);
  });
});

test("POST wakeups: an old id after a move reaches the session's current row", async (t) => {
  await withAgentDir(async () => {
    const previous = globalThis.__ompSessions;
    globalThis.__ompSessions = new Map([[ID, { sessionId: OTHER }]]);
    t.after(() => { globalThis.__ompSessions = previous; });
    const row = add(OTHER, T0 + 60_000, "moved");
    assert.equal((await post(ID, { id: row.id, action: "cancel" })).status, 200);
    assert.deepEqual(listPendingWakeups(OTHER), []);
  });
});

test("POST wakeups refuses what it cannot do, with its codes", async () => {
  await withAgentDir(async () => {
    const row = add(ID, T0 + 60_000, "row");
    const code = async (id, body, init) => { const response = await post(id, body, init); return [response.status, (await response.json()).code]; };
    assert.deepEqual(await code(ID, { id: row.id }), [400, "invalid_wakeup_action"]);
    assert.deepEqual(await code(ID, { id: row.id, action: "snooze" }), [400, "invalid_wakeup_action"]);
    assert.deepEqual(await code(ID, { action: "cancel" }), [400, "invalid_wakeup_action"]);
    assert.deepEqual(await code(ID, "{not json"), [400, "invalid_json"]);
    assert.deepEqual(await code(ID, { id: "no-such-row", action: "cancel" }), [404, "wakeup_not_found"]);
    assert.deepEqual(await code(OTHER, { id: row.id, action: "cancel" }), [404, "wakeup_not_found"], "another session's row");
    assert.ok(claimWakeup(row.id, Date.now()), "a live claim, as a send under way holds");
    assert.deepEqual(await code(ID, { id: row.id, action: "cancel" }), [409, "wakeup_sending"]);
    assert.deepEqual(await code(ID, { id: row.id, action: "now" }), [409, "wakeup_sending"]);
    assert.equal(listPendingWakeups(ID).length, 1);
  });
  await withAgentDir(async ({ setSettings }) => {
    setSettings({ agentToolsEnabled: false });
    const row = add(ID, T0 + 60_000, "row");
    const now = await post(ID, { id: row.id, action: "now" });
    assert.equal(now.status, 409);
    assert.equal((await now.json()).code, "agent_tools_disabled");
    assert.equal(listPendingWakeups(ID)[0].early, false, "nothing was triggered");
    assert.equal((await post(ID, { id: row.id, action: "cancel" })).status, 200, "cancelling needs no tools");
  });
});

test("deleting or archiving a session removes its wake-ups", async () => {
  await withAgentDir(async (world) => {
    add(ID, T0 + 60_000, "a");
    const kept = add(OTHER, T0 + 60_000, "b");
    const archived = await sessionArchiveRoute.POST(new Request(`http://localhost/api/sessions/${ID}/archive`, { method: "POST" }), { params: Promise.resolve({ id: ID }) });
    assert.equal(archived.status, 200);
    assert.deepEqual(listPendingWakeups(ID), []);
    assert.deepEqual(listPendingWakeups(OTHER).map((wakeup) => wakeup.id), [kept.id]);
    writeFileSync(join(world.projectDir, "2026-12-30_c.jsonl"), `${JSON.stringify({ type: "session", version: 3, id: ID, cwd: world.projectDir, timestamp: "2026-12-30T18:31:00.000Z" })}\n`);
    invalidateSessionListCache();
    add(ID, T0 + 60_000, "c");
    const deleted = await sessionRoute.DELETE(new Request(`http://localhost/api/sessions/${ID}`, { method: "DELETE" }), { params: Promise.resolve({ id: ID }) });
    assert.equal(deleted.status, 200);
    assert.deepEqual(listPendingWakeups(ID), []);
    assert.deepEqual(listPendingWakeups(OTHER).map((wakeup) => wakeup.id), [kept.id]);
  });
});

test("GET /api/sessions: the ETag holds while the wake-ups do, and moves when they change; the cached rows are left as they are", async () => {
  await withAgentDir(async () => {
    const { listAllSessions } = await import("../session-reader.ts");
    const row = add(ID, T0 + 60_000, "a");
    const get = async () => sessionsListRoute.GET(new Request("http://localhost/api/sessions"));
    const first = await get();
    const tag = first.headers.get("etag");
    assert.ok(tag, "an ETag is computed");
    const text = await first.text();
    const second = await get();
    assert.equal(second.headers.get("etag"), tag, "the same wake-ups, the same tag");
    assert.equal(await second.text(), text, "and the same bytes");
    const cached = await listAllSessions();
    assert.ok(cached.some((session) => session.id === ID));
    assert.ok(cached.every((session) => !("wakeups" in session)), "the cached session rows carry no wake-ups: the list copied them");
    assert.equal((await post(ID, { id: row.id, action: "cancel" })).status, 200);
    const third = await get();
    assert.notEqual(third.headers.get("etag"), tag, "a cancelled wake-up changes the list");
    assert.ok((await third.json()).sessions.every((session) => !("wakeups" in session)));
  });
});
