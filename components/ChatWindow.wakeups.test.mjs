import assert from "node:assert/strict";
import "../tests/setup-dom.mjs";
import test from "node:test";
import { buildInputHistory, postWakeupAction } from "./ChatWindow.tsx";
const { formatApiError } = await import("../lib/i18n/api-error.ts");

function stubFetch(respond) {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
    return respond(requests.length - 1);
  };
  return requests;
}

test("ArrowUp history leaves origin messages out", () => {
  const wakeupOrigin = { v: 1, kind: "wakeup", sentAt: "2026-12-30T18:31:00.000Z" };
  const sessionOrigin = { v: 1, kind: "session", sentAt: "2026-12-30T18:31:00.000Z" };
  const messages = [
    { role: "user", content: "first" },
    { role: "user", content: "second" },
    { role: "user", content: "[Wake-up you set for yourself on 2026-12-30 at 19:31, due 2026-12-30T23:50:00+01:00. Sent by omp-web, not typed by the user.]\n\ncheck", origin: wakeupOrigin },
    { role: "assistant", content: "reply" },
    { role: "user", content: "from another session", origin: sessionOrigin },
    { role: "user", content: "second" },
  ];
  assert.deepEqual(buildInputHistory(messages), ["first", "second"], "origin texts and duplicates are not history");
});

test("a wake-up action posts the id and action and returns the answer's pending list", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const wakeups = [{ id: "w2", dueAt: 2_000, createdAt: 1_000, note: "Later" }];
  const requests = stubFetch(() => Response.json({ wakeups }));
  const answer = await postWakeupAction("s1", "w1", "cancel");
  assert.deepEqual(answer, { ok: true, wakeups });
  assert.deepEqual(requests, [{ url: "/api/sessions/s1/wakeups", method: "POST", body: { id: "w1", action: "cancel" } }]);
  const now = await postWakeupAction("s/2", "w9", "now");
  assert.equal(now.ok, true);
  assert.equal(requests[1].url, "/api/sessions/s%2F2/wakeups");
  assert.deepEqual(requests[1].body, { id: "w9", action: "now" });
});

test("every wake-up refusal surfaces the server's translated error text", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const cases = [
    [400, "invalid_wakeup_action", "The request must name a wake-up and cancel it or wake it now."],
    [404, "wakeup_not_found", "That wake-up is no longer pending."],
    [409, "wakeup_sending", "That wake-up is being sent right now."],
    [409, "agent_tools_disabled", "Agent tools are off, so omp-web sends no wake-ups."],
  ];
  for (const [status, code, error] of cases) {
    const payload = { error, code };
    stubFetch(() => Response.json(payload, { status }));
    const answer = await postWakeupAction("s1", "w1", code === "agent_tools_disabled" ? "now" : "cancel");
    assert.deepEqual(answer, { ok: false, error: formatApiError(payload) }, code);
    assert.ok(answer.error.length > 0, code);
  }
});

test("a malformed success or a failed request is reported as a generic refusal", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  stubFetch(() => Response.json({ wakeups: [{ id: "w1" }] }));
  assert.deepEqual(await postWakeupAction("s1", "w1", "cancel"), { ok: false, error: formatApiError(null) });
  stubFetch(() => { throw new Error("offline"); });
  assert.deepEqual(await postWakeupAction("s1", "w1", "cancel"), { ok: false, error: formatApiError(null) });
});
