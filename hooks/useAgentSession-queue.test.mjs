import assert from "node:assert/strict";
import test from "node:test";
import { EMPTY_SERVER_OUTBOX, applyOutboxSnapshot, markOutboxUncertain, mergeHeldMessages, queuedHeldMessages, queuedOnTheWay, rememberLocalOutbox, rememberOutboxEntries } from "./useAgentSession-queue.ts";
import { readQueueSnapshot } from "../lib/client-message-ids";

const local = (id, createdAt, enqueueOrder) => ({ id, sessionId: "s", scope: "scope", mode: "followUp", message: id, state: "sending", createdAt, enqueueOrder });
const stored = (id, createdAt, state = "held") => ({ id, sessionId: "s", mode: "followUp", message: id, state, createdAt });
const order = (held) => held.map(({ id, local }) => `${id}:${local ? "browser" : "server"}`);

test("held messages keep delivery order across the browser-to-server handoff, whatever the two clocks say", () => {
  // Saved offline at 100 and 200 in this browser; the server accepted the first at 1000 and another device's at 1500.
  const browser = [local("first", 100, 1), local("second", 200, 2)];
  const server = applyOutboxSnapshot(EMPTY_SERVER_OUTBOX, [stored("first", 1000), stored("other-device", 1500)]);
  assert.deepEqual(order(mergeHeldMessages("s", browser, [], server)), ["first:server", "other-device:server", "second:browser"]);
});

test("a confirmation the server snapshot has not covered yet replaces the browser copy and stays ahead of later local entries", () => {
  const browser = [local("first", 100, 1), local("second", 200, 2), local("third", 300, 3)];
  const server = applyOutboxSnapshot(EMPTY_SERVER_OUTBOX, [stored("first", 1000)]);
  const confirmed = [stored("second", 1100), stored("gone", 900, "delivered")];
  assert.deepEqual(order(mergeHeldMessages("s", browser, confirmed, server)), ["first:server", "second:server", "third:browser"]);
  assert.deepEqual(order(mergeHeldMessages("s", [local("gone", 50, 0)], confirmed, EMPTY_SERVER_OUTBOX)), ["second:server"], "a delivered confirmation removes the browser copy");
});

test("a bridge kept after the server settled its row keeps its place ahead of the rows queued after it", () => {
  const pending = applyOutboxSnapshot(EMPTY_SERVER_OUTBOX, [stored("A", 1000), stored("B", 1100)]);
  // A is dispatched and native-settled; this peer has not seen its echo yet.
  const dispatched = applyOutboxSnapshot(pending, [stored("B", 1100)], ["A"], ["A"]);
  assert.deepEqual(order(mergeHeldMessages("s", [], [], dispatched)), ["A:server", "B:server"]);
  assert.deepEqual(order(mergeHeldMessages("s", [local("C", 300, 3)], [], dispatched)), ["A:server", "B:server", "C:browser"],
    "this browser's first-leg rows still come last");
  const uncertain = markOutboxUncertain(dispatched, ["A"]);
  const held = mergeHeldMessages("s", [], [], uncertain);
  assert.deepEqual(order(held), ["A:server", "B:server"], "an uncertain bridge keeps its position");
  assert.equal(held[0].state, "failed");
  assert.equal(held[0].mayHaveBeenSent, true);
});

test("the server snapshot's FIFO wins over the order this browser first remembered its rows in", () => {
  // This browser typed A first and remembered it; the server (with another device's B ahead of it) queued [B, A].
  const remembered = rememberOutboxEntries(EMPTY_SERVER_OUTBOX, [local("A", 100, 1)], true);
  const server = applyOutboxSnapshot(remembered, [stored("B", 1000), stored("A", 1100)]);
  assert.deepEqual(order(mergeHeldMessages("s", [], [], server)), ["B:server", "A:server"]);
  // A bridge keeps its place relative to rows it was seen before, whatever order the snapshot lists them in.
  const withBridge = applyOutboxSnapshot(applyOutboxSnapshot(EMPTY_SERVER_OUTBOX, [stored("X", 900), stored("B", 1000), stored("A", 1100)]),
    [stored("A", 1100), stored("B", 1000)], ["X"], ["X"]);
  assert.deepEqual(order(mergeHeldMessages("s", [], [], withBridge)), ["X:server", "A:server", "B:server"], "the snapshot's own order is not rewritten around a bridge");
});

test("queue snapshots retain aligned native client IDs, including uncorrelated slots", () => {
  assert.deepEqual(readQueueSnapshot({
    steering: ["same text", "same text"], followUp: ["later"],
    clientMessageIds: { steering: ["first-intent", null], followUp: ["later-intent"] },
  }), {
    steering: ["same text", "same text"], followUp: ["later"],
    clientMessageIds: { steering: ["first-intent", null], followUp: ["later-intent"] },
  });
  assert.deepEqual(readQueueSnapshot({ steering: ["legacy"], followUp: [] }), { steering: ["legacy"], followUp: [] },
    "legacy snapshots stay uncorrelated rather than acquiring guessed IDs");
  assert.deepEqual(readQueueSnapshot({
    steering: ["first", 42, "third"], followUp: [],
    clientMessageIds: { steering: ["first-id", "invalid-text-id", "third-id"], followUp: [] },
  }), {
    steering: ["first", "third"], followUp: [],
    clientMessageIds: { steering: ["first-id", "third-id"], followUp: [] },
  }, "filtering malformed queue text preserves its original ID alignment");
  assert.deepEqual(readQueueSnapshot({
    steering: ["first", "second"], followUp: [],
    clientMessageIds: { steering: ["cannot-prove-alignment"], followUp: [] },
  })?.clientMessageIds, { steering: [null, null], followUp: [] }, "misaligned ID arrays cannot identify either queue slot");
});

test("a worker replay of a browser copy never moves a server-remembered row back to its source session", () => {
  // The server moved the row to session "moved" (a native move); the worker still lists it under the session it was typed in.
  const moved = { ...stored("row", 1000, "delivered"), sessionId: "moved", settlement: "native" };
  let outbox = rememberOutboxEntries(EMPTY_SERVER_OUTBOX, [moved]);
  assert.equal(outbox.known.get("row")?.sessionId, "moved");
  for (let replay = 0; replay < 2; replay++) {
    outbox = rememberOutboxEntries(outbox, [local("row", 100, 1)], true);
    assert.equal(outbox.known.get("row")?.sessionId, "moved", `replay ${replay + 1}`);
  }
  assert.deepEqual(order(mergeHeldMessages("moved", [], [], outbox)), ["row:server"], "the moved session still shows its bridge");
  // A browser-only row has nothing to protect: its replay still remembers the browser's payload.
  assert.equal(rememberOutboxEntries(EMPTY_SERVER_OUTBOX, [local("only-here", 100, 1)], true).known.get("only-here")?.sessionId, "s");
});

test("a queued prompt shows the live status of its unconfirmed outbox record, never a confirmed or unrelated one", () => {
  const held = [
    { id: "steer-1", mode: "steer", message: "please steer", local: true, state: "sending" },
    { id: "follow-1", mode: "followUp", message: "later", local: true, state: "failed" },
    { id: "prompt-1", mode: "prompt", message: "", images: [{ type: "image", data: "AAAA", mimeType: "image/png" }], local: true, state: "sending" },
    { id: "confirmed", mode: "steer", message: "already confirmed", local: false, state: "held" },
  ];
  // No native client message ids (an older omp): matched by mode and text, each record once.
  const matched = queuedHeldMessages({ steering: ["please steer", "already confirmed", "steer of another device"], followUp: ["later"] }, held);
  assert.deepEqual(matched.steering.map((entry) => entry?.id ?? null), ["steer-1", null, null]);
  assert.deepEqual(matched.followUp.map((entry) => entry?.id ?? null), ["follow-1"]);
  // A slot reporting the outbox's own native id proves the server stored and dispatched it: confirmed.
  assert.deepEqual(queuedHeldMessages({ steering: ["please steer"], followUp: [], clientMessageIds: { steering: ["steer-1"], followUp: [] } }, held).steering, [null]);
  // A steer record never matches a follow-up slot; omp labels an image-only message "[Image]".
  assert.equal(queuedHeldMessages({ steering: [], followUp: ["please steer"] }, held).followUp[0], null);
  assert.equal(queuedHeldMessages({ steering: [], followUp: ["[Image]"] }, held).followUp[0]?.id, "prompt-1");
  // Twice the same text: only as many slots match as there are records.
  const twice = queuedHeldMessages({ steering: ["please steer", "please steer"], followUp: [] }, held);
  assert.deepEqual(twice.steering.map((entry) => entry?.id ?? null), ["steer-1", null]);
});

test("only this chat's entries from the worker's all-session list are remembered", () => {
  const elsewhere = { ...local("elsewhere", 100, 1), sessionId: "other" };
  const remembered = rememberLocalOutbox(EMPTY_SERVER_OUTBOX, [elsewhere, local("here", 200, 2)], "s");
  assert.deepEqual([...remembered.known.keys()], ["here"]);
  assert.equal(rememberLocalOutbox(EMPTY_SERVER_OUTBOX, [elsewhere, local("here", 200, 2)], null).known.size, 0, "a chat with no session yet remembers nothing");
  assert.equal(rememberOutboxEntries(EMPTY_SERVER_OUTBOX, [elsewhere], true).known.has("elsewhere"), true, "the unfiltered remember is what let it pin the payload");
});

test("messages on their way are listed until omp's queue has each of them, by id or, without one, by text", () => {
  const steer = (id, message, extra) => ({ id, mode: "steer", message, state: "sending", createdAt: 1, local: true, ...extra });
  const ids = (way) => ({ steering: way.steering.map((each) => each.id), followUp: way.followUp.map((each) => each.id) });
  const arriving = [steer("s1", "same"), steer("s2", "same"), { ...steer("f1", "later"), mode: "followUp" }, steer("s3", "", { images: [{}] })];
  assert.deepEqual(ids(queuedOnTheWay(null, arriving)), { steering: ["s1", "s2", "s3"], followUp: ["f1"] });
  assert.deepEqual(ids(queuedOnTheWay({ steering: ["same"], followUp: [], clientMessageIds: { steering: ["s2"], followUp: [] } }, arriving)),
    { steering: ["s1", "s3"], followUp: ["f1"] }, "an id in the queue stands for that message only");
  assert.deepEqual(ids(queuedOnTheWay({ steering: ["same", "[Image]"], followUp: ["same"] }, arriving)), { steering: ["s2"], followUp: ["f1"] },
    "one slot without an id takes one message of its kind");
});
