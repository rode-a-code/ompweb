import assert from "node:assert/strict";
import test from "node:test";

const { createServerTiming, formatServerTiming, withServerTiming } = await import("./load-timing.ts");

test("Server-Timing helper measures sync and async spans and formats them as a header", async () => {
  const timing = createServerTiming();
  const sync = timing.time("serialise", () => {
    let total = 0;
    for (let i = 0; i < 1000; i += 1) total += i;
    return total;
  });
  assert.equal(sync, 499500);
  const asyncValue = await timing.timeAsync("host-list", async () => {
    await Promise.resolve();
    return "ok";
  });
  assert.equal(asyncValue, "ok");
  timing.add("pins", 1.23456);
  timing.add("running", Number.NaN);
  const spans = timing.spans();
  assert.deepEqual(spans.map((sample) => sample.span), ["serialise", "host-list", "pins"]);
  for (const sample of spans) {
    assert.equal(typeof sample.ms, "number");
    assert.ok(sample.ms >= 0 && Number.isFinite(sample.ms));
  }
  assert.equal(spans[2].ms, 1.23);
  assert.equal(timing.header(), formatServerTiming(spans));
  assert.match(timing.header(), /^serialise;dur=\d+(\.\d+)?, host-list;dur=\d+(\.\d+)?, pins;dur=1\.23$/);
});

test("formatServerTiming is empty for no spans", () => {
  assert.equal(formatServerTiming([]), "");
});

test("withServerTiming attaches the header and leaves the response usable", async () => {
  const timing = createServerTiming();
  timing.add("host-list", 12.5);
  timing.add("serialise", 0.4);
  const response = withServerTiming(Response.json({ ok: true }), timing);
  assert.equal(response.headers.get("server-timing"), "host-list;dur=12.5, serialise;dur=0.4");
  assert.deepEqual(await response.json(), { ok: true });

  const empty = withServerTiming(new Response(null, { status: 304 }), createServerTiming());
  assert.equal(empty.status, 304);
  assert.equal(empty.headers.get("server-timing"), null);
});
