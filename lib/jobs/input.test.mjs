import assert from "node:assert/strict";
import test from "node:test";

const { parseJobInput } = await import("./input.ts");

const MINUTE = 60_000;
const NOW = 1_790_000_000_000;
const FUTURE = NOW + 60 * MINUTE;

function valid(overrides = {}) {
  return {
    name: "Morning brief",
    prompt: "Summarize the news",
    schedule: { kind: "days", days: [1, 3], time: "08:00" },
    timeZone: "Europe/Berlin",
    where: "new",
    hostId: "local",
    cwd: "/work",
    tells: "always",
    catchUp: false,
    maxMinutes: 30,
    maxCost: 2,
    ...overrides,
  };
}

function without(value, ...keys) {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

function parse(value, keepPast) {
  return parseJobInput(value, NOW, keepPast);
}

function ok(value, keepPast) {
  const result = parse(value, keepPast);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.input;
}

function invalid(value, field, keepPast) {
  const result = parse(value, keepPast);
  assert.equal(result.ok, false, `expected a failure for ${field}`);
  assert.equal(result.field, field);
  assert.equal(typeof result.error, "string");
  assert.ok(result.error.length > 0);
  return result;
}

test("valid input produces a fresh normalized JobInput and drops unknown keys", () => {
  const raw = valid();
  const input = ok({ ...raw, extra: "dropped", id: "not-an-input", sessionId: "not-an-input" });
  assert.deepEqual(input, raw);
  assert.notEqual(input, raw);
  assert.ok(!("extra" in input));
  assert.ok(!("id" in input));
  assert.ok(!("sessionId" in input));
});

test("strings are trimmed and schedule days are unique and sorted", () => {
  const raw = valid({
    name: "  Morning  ",
    prompt: "  Do the thing  ",
    schedule: { kind: "days", days: [5, 1, 3, 1, 5], time: " 08:00 " },
    timeZone: " Europe/Berlin ",
    hostId: " local ",
    cwd: " /work/project ",
    tells: " changed ",
  });
  const input = ok(raw);
  assert.equal(input.name, "Morning");
  assert.equal(input.prompt, "Do the thing");
  assert.deepEqual(input.schedule, { kind: "days", days: [1, 3, 5], time: "08:00" });
  assert.equal(input.timeZone, "Europe/Berlin");
  assert.equal(input.hostId, "local");
  assert.equal(input.cwd, "/work/project");
  assert.equal(input.tells, "changed");
  assert.notEqual(input.schedule, raw.schedule);
  assert.notEqual(input.schedule.days, raw.schedule.days);
});

test("name: 1-80 characters and one line", () => {
  assert.equal(ok(valid({ name: "x".repeat(80) })).name.length, 80);
  invalid(valid({ name: "x".repeat(81) }), "name");
  for (const bad of ["", "   ", 5, null, undefined, {}]) invalid(valid({ name: bad }), "name");
  for (const bad of ["First\nSecond", "First\rSecond", "First\u2028Second", "First\u2029Second"]) invalid(valid({ name: bad }), "name");
  assert.equal(ok(valid({ name: " First \n " })).name, "First", "trailing newline is trimmed away");
  invalid(without(valid(), "name"), "name");
});

test("prompt: 1-20000 characters", () => {
  assert.equal(ok(valid({ prompt: "x".repeat(20_000) })).prompt.length, 20_000);
  invalid(valid({ prompt: "x".repeat(20_001) }), "prompt");
  for (const bad of ["", "   ", 5, null, undefined, []]) invalid(valid({ prompt: bad }), "prompt");
  invalid(without(valid(), "prompt"), "prompt");
});

test("schedule days: at least one valid weekday, strict HH:MM", () => {
  assert.deepEqual(ok(valid({ schedule: { kind: "days", days: [0, 6], time: "00:00" } })).schedule, { kind: "days", days: [0, 6], time: "00:00" });
  assert.deepEqual(ok(valid({ schedule: { kind: "days", days: [3], time: "23:59" } })).schedule, { kind: "days", days: [3], time: "23:59" });
  for (const days of [[], [7], [-1], [1.5], ["1"], [null], "1", 1, undefined]) {
    invalid(valid({ schedule: { kind: "days", days, time: "08:00" } }), "schedule");
  }
  for (const time of ["9:00", "08:0", "08:60", "24:00", "08:00:00", "0800", "", "  ", 800, undefined]) {
    invalid(valid({ schedule: { kind: "days", days: [1], time } }), "schedule");
  }
});

test("schedule every: integer minutes 5 to 10080", () => {
  for (const minutes of [5, 30, 10_080]) {
    assert.deepEqual(ok(valid({ schedule: { kind: "every", minutes } })).schedule, { kind: "every", minutes });
  }
  for (const minutes of [4, 10_081, 4.5, 5.5, "30", NaN, Infinity, undefined, null]) {
    invalid(valid({ schedule: { kind: "every", minutes } }), "schedule");
  }
  assert.deepEqual(ok(valid({ schedule: { kind: "every", minutes: 30, days: [1], time: "09:00", extra: true } })).schedule,
    { kind: "every", minutes: 30 });
});

test("schedule once: epoch ms strictly in the future, unless unchanged from keepPast", () => {
  assert.deepEqual(ok(valid({ schedule: { kind: "once", at: FUTURE } })).schedule, { kind: "once", at: FUTURE });
  assert.deepEqual(ok(valid({ schedule: { kind: "once", at: FUTURE, extra: 1 } })).schedule, { kind: "once", at: FUTURE });
  for (const at of [NOW, NOW - 1, NOW - 60_000]) invalid(valid({ schedule: { kind: "once", at } }), "schedule");
  for (const at of [NOW + 1.5, "tomorrow", NaN, Infinity, -Infinity, 1e20, null, undefined]) {
    invalid(valid({ schedule: { kind: "once", at } }), "schedule");
  }

  const past = NOW - MINUTE;
  const pastSchedule = { kind: "once", at: past };
  assert.deepEqual(ok(valid({ schedule: pastSchedule }), pastSchedule).schedule, pastSchedule);
  assert.deepEqual(ok(valid({ schedule: { kind: "once", at: NOW } }), { kind: "once", at: NOW }).schedule, { kind: "once", at: NOW });
  invalid(valid({ schedule: pastSchedule }), "schedule", { kind: "once", at: past - 1 });
  invalid(valid({ schedule: pastSchedule }), "schedule", { kind: "once", at: past + 1 });
  invalid(valid({ schedule: pastSchedule }), "schedule", { kind: "days", days: [1], time: "08:00" });
  invalid(valid({ schedule: pastSchedule }), "schedule", { kind: "every", minutes: 30 });

  // A future once does not need keepPast, and keepPast does not make any other past time valid.
  assert.deepEqual(ok(valid({ schedule: { kind: "once", at: FUTURE } }), pastSchedule).schedule, { kind: "once", at: FUTURE });
  assert.deepEqual(ok(valid({ schedule: { kind: "once", at: NOW + 1 } }), pastSchedule).schedule, { kind: "once", at: NOW + 1 });
  invalid(valid({ schedule: { kind: "once", at: past - 1 } }), "schedule", pastSchedule);
});

test("schedule must be an object with a known kind", () => {
  for (const schedule of [undefined, null, "days", 5, [], {}, { kind: "monthly" }, { kind: 5 }]) {
    invalid(valid({ schedule }), "schedule");
  }
});

test("timeZone: valid IANA zone only", () => {
  for (const zone of ["Europe/Berlin", "Asia/Kolkata", "America/New_York", "UTC", "Pacific/Auckland", "Australia/Lord_Howe"]) {
    assert.equal(ok(valid({ timeZone: zone })).timeZone, zone);
  }
  for (const timeZone of ["", "  ", "Mars/Phobos", "Europe/Berlinn", "+02:00", "UTC+02:00", "Europe/Berlin x", 5, null, undefined]) {
    invalid(valid({ timeZone }), "timeZone");
  }
  invalid(without(valid(), "timeZone"), "timeZone");
});

test("where: only new or same", () => {
  assert.equal(ok(valid({ where: "new" })).where, "new");
  assert.equal(ok(valid({ where: "same" })).where, "same");
  assert.equal(ok(valid({ where: " same " })).where, "same");
  for (const where of ["session", "local", "", 5, null, undefined, "NEW"]) invalid(valid({ where }), "where");
});

test("hostId and cwd are required non-empty strings for new and same", () => {
  for (const where of ["new", "same"]) {
    assert.equal(ok(valid({ where, hostId: " host-1 ", cwd: " /a/b " })).hostId, "host-1");
    assert.equal(ok(valid({ where, hostId: "host-1", cwd: " /a/b " })).cwd, "/a/b");
    for (const hostId of ["", "   ", 5, null, undefined]) invalid(valid({ where, hostId }), "hostId");
    for (const cwd of ["", "   ", 5, null, undefined]) invalid(valid({ where, cwd }), "cwd");
    invalid(without(valid({ where }), "hostId"), "hostId");
    invalid(without(valid({ where }), "cwd"), "cwd");
  }
});

test("model and thinkingLevel are validated for new and same", () => {
  for (const where of ["new", "same"]) {
    const input = ok(valid({ where, model: { provider: " anthropic ", modelId: " claude ", extra: 1 }, thinkingLevel: " high " }));
    assert.deepEqual(input.model, { provider: "anthropic", modelId: "claude" });
    assert.equal(input.thinkingLevel, "high");
    assert.ok(!("model" in ok(valid({ where, model: null, thinkingLevel: null }))));
    assert.ok(!("model" in ok(without(valid({ where }), "model", "thinkingLevel"))));

    for (const model of ["p/m", [], 5, {}, { provider: "p" }, { modelId: "m" }, { provider: "", modelId: "m" }, { provider: "p", modelId: " " }, { provider: 5, modelId: "m" }]) {
      invalid(valid({ where, model }), "model");
    }
    for (const thinkingLevel of ["", "   ", 5, {}, []]) invalid(valid({ where, thinkingLevel }), "thinkingLevel");
  }
});

test("tells: always, changed, failed or never", () => {
  for (const tells of ["always", "changed", "failed", "never"]) {
    assert.equal(ok(valid({ tells })).tells, tells);
  }
  for (const tells of ["sometimes", "", "ALWAYS", 5, null, undefined]) invalid(valid({ tells }), "tells");
  invalid(without(valid(), "tells"), "tells");
});

test("catchUp: boolean required", () => {
  assert.equal(ok(valid({ catchUp: true })).catchUp, true);
  assert.equal(ok(valid({ catchUp: false })).catchUp, false);
  for (const catchUp of ["true", 1, 0, null, undefined, {}]) invalid(valid({ catchUp }), "catchUp");
  invalid(without(valid(), "catchUp"), "catchUp");
});

test("maxMinutes: 1 to 1440, null off, default 30", () => {
  assert.equal(ok(without(valid(), "maxMinutes")).maxMinutes, 30);
  assert.equal(ok(valid({ maxMinutes: null })).maxMinutes, null);
  assert.equal(ok(valid({ maxMinutes: 1 })).maxMinutes, 1);
  assert.equal(ok(valid({ maxMinutes: 1440 })).maxMinutes, 1440);
  for (const maxMinutes of [0, 1441, -1, 1.5, 30.5, "30", NaN, Infinity]) {
    invalid(valid({ maxMinutes }), "maxMinutes");
  }
});

test("maxCost: 0.01 to 1000 dollars, rounded to cents, null off, default 2", () => {
  assert.equal(ok(without(valid(), "maxCost")).maxCost, 2);
  assert.equal(ok(valid({ maxCost: null })).maxCost, null);
  assert.equal(ok(valid({ maxCost: 0.01 })).maxCost, 0.01);
  assert.equal(ok(valid({ maxCost: 1000 })).maxCost, 1000);
  assert.equal(ok(valid({ maxCost: 1.234 })).maxCost, 1.23);
  assert.equal(ok(valid({ maxCost: 1.235 })).maxCost, 1.24);
  assert.equal(ok(valid({ maxCost: 3.456 })).maxCost, 3.46);
  assert.equal(ok(valid({ maxCost: 2.999 })).maxCost, 3);
  assert.equal(ok(valid({ maxCost: 0.006 })).maxCost, 0.01);
  for (const maxCost of [0, -1, 0.004, 1000.01, -0.01, "2", NaN, Infinity, -Infinity, true, {}]) {
    invalid(valid({ maxCost }), "maxCost");
  }
});

test("a non-object root fails with a field key", () => {
  for (const value of [null, undefined, "job", 5, [], true]) {
    const result = parse(value);
    assert.equal(result.ok, false);
    assert.equal(result.field, "name");
    assert.equal(typeof result.error, "string");
  }
});

test("parseJobInput does not mutate its input", () => {
  const raw = valid({
    name: "  Name  ",
    schedule: { kind: "days", days: [3, 1, 1], time: " 09:00 " },
    model: { provider: " p ", modelId: " m ", extra: 1 },
  });
  const snapshot = JSON.parse(JSON.stringify(raw));
  ok(raw);
  assert.deepEqual(raw, snapshot);
});
