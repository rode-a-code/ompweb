import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
const { act, cleanup, renderHook } = await import("@testing-library/react/pure.js");
const { useArrivingQueued } = await import("./useArrivingQueued.ts");

afterEach(cleanup);

const held = (id, mode, state, extra) => ({ id, mode, state, message: id, createdAt: Date.now(), local: true, ...extra });
const ids = ({ arriving, bubbles }) => ({ arriving: arriving.map((each) => each.id), bubbles: bubbles.map((each) => each.id) });

test("steers and follow-ups on their way are arriving for a second; prompts and known-unqueued ones are bubbles at once", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = [held("prompt", "prompt", "sending"), held("steer", "steer", "sending"), held("later", "followUp", "held", { local: false }), held("failed", "steer", "failed"), held("away", "followUp", "waiting_host")];
  const view = renderHook(({ list }) => useArrivingQueued(list), { initialProps: { list: first } });
  assert.deepEqual(ids(view.result.current), { arriving: ["steer", "later"], bubbles: ["prompt", "failed", "away"] });
  act(() => t.mock.timers.tick(600));
  const second = [...first.slice(0, 1), held("steer", "steer", "delivering"), ...first.slice(2), held("new", "steer", "sending")];
  act(() => view.rerender({ list: second }));
  act(() => t.mock.timers.tick(400));
  assert.deepEqual(ids(view.result.current), { arriving: ["new"], bubbles: ["prompt", "steer", "later", "failed", "away"] }, "the second runs on across state changes, for each message on its own");
  // Host back online: what the chat already shows as a bubble does not move into the strip.
  act(() => view.rerender({ list: [held("away", "followUp", "delivering"), held("failed", "steer", "sending")] }));
  assert.deepEqual(ids(view.result.current), { arriving: [], bubbles: ["away", "failed"] });
});

test("a message that already waited when the session opens is a bubble at once, not a strip row for a second", () => {
  const list = [held("old", "followUp", "held", { local: false, createdAt: Date.now() - 60_000 })];
  const view = renderHook(() => useArrivingQueued(list));
  assert.deepEqual(ids(view.result.current), { arriving: [], bubbles: ["old"] });
});

test("one message's second does not bring back another that became a bubble meanwhile", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = held("first", "steer", "sending");
  const view = renderHook(({ list }) => useArrivingQueued(list), { initialProps: { list: [first] } });
  act(() => view.rerender({ list: [first, held("away", "steer", "waiting_host")] }));
  act(() => t.mock.timers.tick(1000));
  act(() => view.rerender({ list: [first, held("away", "steer", "delivering")] }));
  assert.deepEqual(ids(view.result.current), { arriving: [], bubbles: ["first", "away"] });
});
