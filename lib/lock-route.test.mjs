import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setSystemTime } from "bun:test";

const route = await import("../app/api/lock/route.ts");
const lock = await import("./session-lock.ts");
const { requestOwner } = await import("./web-auth.ts");
const { lockStatusFor } = await import("./session-lock-view.ts");

async function withAgentDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-lock-route-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    return await run(dir);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

function lockRequest(browser, method = "GET", body) {
  const headers = { cookie: `omp_web_session=${browser}` };
  if (body !== undefined && typeof body !== "string") headers["content-type"] = "application/json";
  return new Request("http://localhost/api/lock", {
    method,
    headers,
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

const post = (browser, body) => route.POST(lockRequest(browser, "POST", body));
const get = (browser) => route.GET(lockRequest(browser));

test("GET reports the lock status; setup unlocks the setter and leaves another browser locked", async () => {
  await withAgentDir(async () => {
    const initial = await get("alice");
    assert.equal(initial.status, 200);
    assert.deepEqual(await initial.json(), {
      configured: false,
      unlocked: true,
      autoLockMinutes: 30,
      ids: [],
      sessions: [],
      workspaces: [],
      remainingMs: null,
      working: 0,
      waiting: 0,
    });

    const setup = await post("alice", { op: "setup", pin: "1234" });
    assert.equal(setup.status, 200);
    const alice = await setup.json();
    assert.equal(alice.configured, true);
    assert.equal(alice.unlocked, true);
    assert.ok(alice.remainingMs > 0 && alice.remainingMs <= 30 * 60_000, `remaining ${alice.remainingMs}`);

    const bob = await (await get("bob")).json();
    assert.equal(bob.configured, true);
    assert.equal(bob.unlocked, false);
    assert.equal(bob.remainingMs, null);
    assert.deepEqual(bob.sessions, []);
    assert.deepEqual(bob.workspaces, []);
    assert.notEqual(requestOwner(lockRequest("alice")), requestOwner(lockRequest("bob")));

    const again = await post("bob", { op: "setup", pin: "9999" });
    assert.equal(again.status, 409);
    assert.equal((await again.json()).code, "pin_exists");

    const badJson = await post("alice", "{");
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).code, "invalid_request");
    const unknown = await post("alice", { op: "nope" });
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json()).code, "invalid_request");
  });
});

test("auto-lock and protect need a PIN and an unlocked owner", async () => {
  await withAgentDir(async () => {
    const noPinAuto = await post("alice", { op: "auto-lock", minutes: 15 });
    assert.equal(noPinAuto.status, 409);
    assert.equal((await noPinAuto.json()).code, "no_pin");
    const noPinProtect = await post("alice", { op: "protect", sessionId: "s1", on: true });
    assert.equal(noPinProtect.status, 409);
    assert.equal((await noPinProtect.json()).code, "no_pin");

    assert.equal((await post("alice", { op: "setup", pin: "1234" })).status, 200);
    const auto = await post("alice", { op: "auto-lock", minutes: 15 });
    assert.equal(auto.status, 200);
    assert.equal((await auto.json()).autoLockMinutes, 15);
    const lockedAuto = await post("bob", { op: "auto-lock", minutes: 15 });
    assert.equal(lockedAuto.status, 423);
    assert.equal((await lockedAuto.json()).code, "session_locked");
    const badAuto = await post("alice", { op: "auto-lock", minutes: 7 });
    assert.equal(badAuto.status, 400);
    assert.equal((await badAuto.json()).code, "invalid_request");
    assert.equal((await (await post("alice", { op: "auto-lock", minutes: null })).json()).autoLockMinutes, null);

    const protect = await post("alice", { op: "protect", sessionId: "s1", on: true });
    assert.equal(protect.status, 200);
    const protectedSession = await protect.json();
    assert.deepEqual(protectedSession.ids, ["s1"]);
    assert.deepEqual(protectedSession.sessions, ["s1"]);
    const lockedView = await (await get("bob")).json();
    assert.deepEqual(lockedView.ids, ["s1"]);
    assert.deepEqual(lockedView.sessions, []);
    assert.equal((await post("bob", { op: "protect", sessionId: "s1", on: false })).status, 423);
    assert.deepEqual((await (await post("alice", { op: "protect", sessionId: "s1", on: false })).json()).ids, []);
    assert.deepEqual((await (await post("alice", { op: "protect", workspaces: ["/a", "/a-old"], on: true })).json()).workspaces, ["/a"]);
    assert.deepEqual((await (await post("alice", { op: "protect", workspaces: ["/a", "/a-old"], on: false })).json()).workspaces, []);
    assert.equal((await post("alice", { op: "protect", on: true })).status, 400);
    assert.equal((await post("alice", { op: "protect", workspaces: [], on: true })).status, 400);
  });
});

test("unlock waits after wrong PINs, lock/touch/change-pin work and change-pin locks other browsers", async () => {
  try {
    await withAgentDir(async () => {
      assert.equal((await post("alice", { op: "setup", pin: "1234" })).status, 200);
      for (let attempt = 0; attempt < 5; attempt++) {
        const wrong = await post("bob", { op: "unlock", pin: "0000" });
        assert.equal(wrong.status, 403);
        assert.equal((await wrong.json()).code, "wrong_pin");
      }
      const waited = await post("bob", { op: "unlock", pin: "1234" });
      assert.equal(waited.status, 429);
      const waitBody = await waited.json();
      assert.equal(waitBody.code, "pin_wait");
      assert.ok(waitBody.retryAfterMs > 0);
      assert.ok(Number(waited.headers.get("retry-after")) >= 1);

      setSystemTime(new Date(Date.now() + waitBody.retryAfterMs + 1000));
      const unlocked = await post("bob", { op: "unlock", pin: "1234" });
      assert.equal(unlocked.status, 200);
      assert.equal((await unlocked.json()).unlocked, true);
      const invalid = await post("alice", { op: "unlock", pin: "12" });
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).code, "invalid_pin");

      const touched = await post("bob", { op: "touch" });
      assert.equal(touched.status, 200);
      assert.ok((await touched.json()).remainingMs > 0);
      const locked = await post("bob", { op: "lock" });
      assert.equal((await locked.json()).unlocked, false);

      lock.unlockOwner(requestOwner(lockRequest("bob")), "1234");
      const changed = await post("alice", { op: "change-pin", pin: "1234", next: "5678" });
      assert.equal(changed.status, 200);
      assert.equal((await changed.json()).unlocked, true);
      assert.equal((await (await get("bob")).json()).unlocked, false);
      assert.equal((await post("bob", { op: "unlock", pin: "1234" })).status, 403);
      assert.equal((await post("bob", { op: "unlock", pin: "5678" })).status, 200);
    });
  } finally {
    setSystemTime();
  }
});

test("the lock route never logs the PIN", async () => {
  await withAgentDir(async () => {
    const calls = [];
    const spies = ["log", "warn", "error"].map((name) => {
      const original = console[name];
      console[name] = (...args) => calls.push(args.map(String).join(" "));
      return () => { console[name] = original; };
    });
    try {
      assert.equal((await post("alice", { op: "setup", pin: "4321" })).status, 200);
      assert.equal((await post("bob", { op: "unlock", pin: "4321" })).status, 200);
      assert.equal((await post("alice", { op: "change-pin", pin: "4321", next: "8765" })).status, 200);
    } finally {
      for (const restore of spies) restore();
    }
    assert.ok(calls.every((line) => !line.includes("4321") && !line.includes("8765")), calls.join("\n"));
  });
});

test("lockStatusFor counts protected sessions that work and wait for an answer", async () => {
  await withAgentDir(async () => {
    const previous = globalThis.__ompSessions;
    const wrapper = {
      sessionId: "s-run",
      cwd: "/work/project",
      host: { id: "local" },
      isRunning: () => true,
      isAwaitingInput: () => true,
    };
    globalThis.__ompSessions = new Map([["s-run", wrapper]]);
    try {
      lock.setupPin("alice", "1234");
      lock.setSessionProtected("s-run", true);
      const blue = lockStatusFor("bob");
      assert.equal(blue.unlocked, false);
      assert.equal(blue.working, 1);
      assert.equal(blue.waiting, 1);
      assert.deepEqual(blue.ids, ["s-run"]);
      const green = lockStatusFor("alice");
      assert.equal(green.unlocked, true);
      assert.equal(green.working, 1);
      assert.equal(green.waiting, 1);
    } finally {
      globalThis.__ompSessions = previous;
    }
  });
});
