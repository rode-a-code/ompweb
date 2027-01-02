import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  compareRows, jobFormatters, lastRunText, nextText, pastText, rowMeta, runMeta, runTitle, scheduleText, stopsAfterText, upcomingText, zonedDateTime, zonedInstant,
} = await jiti.import("./format.ts");
const en = JSON.parse(readFileSync(new URL("../i18n/locales/en.json", import.meta.url), "utf8"));

const fill = (template, vars = {}) => template.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
const tr = {
  t: (key, vars) => fill(en[key] ?? key, vars),
  tn: (key, count, vars) => fill(en[`${key}.${count === 1 ? "one" : "other"}`], { count, ...vars }),
};
const zone = "Europe/Berlin";
// Monday 4 January 2027, 12:00 in Berlin.
const now = Date.UTC(2027, 0, 4, 11, 0);
const clock = { now, zone, fmt: jobFormatters("en") };
const at = (day, hour, minute = 0) => Date.UTC(2027, 0, day, hour - 1, minute);

const job = {
  id: "j", name: "Brief", prompt: "p", schedule: { kind: "days", days: [0, 1, 2, 3, 4, 5, 6], time: "08:00" }, timeZone: zone, where: "new",
  hostId: "local", cwd: "/w", tells: "always", catchUp: true, maxMinutes: 15, maxCost: 1, createdAt: 0, updatedAt: 0, paused: false,
  anchorAt: 0, nextAt: at(5, 8), sameSessionId: null,
};
const run = {
  id: "r", jobId: "j", slotAt: at(4, 8), startedAt: at(4, 8), endedAt: at(4, 8) + 48_000, state: "worked", late: false, manual: false,
  begun: true, waiting: false, unchanged: false, stopped: false, result: "done", sessionId: "s", hostId: "local", cost: 0.09,
};

test("a schedule is worded by its shape", () => {
  const text = (schedule, timeZone = zone) => scheduleText(tr, schedule, timeZone, clock);
  assert.equal(text(job.schedule), "Every day at 08:00");
  assert.equal(text({ kind: "days", days: [1, 2, 3, 4, 5], time: "07:30" }), "Weekdays at 07:30");
  assert.equal(text({ kind: "days", days: [0], time: "20:00" }), "Sundays at 20:00");
  assert.equal(text({ kind: "days", days: [3, 1], time: "09:00" }), "Mon, Wed at 09:00");
  assert.equal(text({ kind: "every", minutes: 360 }), "Every 6 hours");
  assert.equal(text({ kind: "every", minutes: 60 }), "Every hour");
  assert.equal(text({ kind: "every", minutes: 30 }), "Every 30 min");
  assert.equal(text({ kind: "every", minutes: 90 }), "Every 90 min");
  assert.equal(text({ kind: "once", at: at(5, 18) }), "Once, 5 Jan 18:00");
});

test("a job's zone is named only when it is not the browser's", () => {
  assert.equal(scheduleText(tr, job.schedule, "Asia/Kolkata", clock), "Every day at 08:00 (Asia/Kolkata)");
  assert.equal(scheduleText(tr, { kind: "every", minutes: 30 }, "Asia/Kolkata", clock), "Every 30 min");
});

test("the row says what it does and where", () => {
  assert.equal(rowMeta(tr, job, clock), "Every day at 08:00 · New session each time");
  assert.equal(rowMeta(tr, { ...job, where: "same" }, clock), "Every day at 08:00 · Same session");
  assert.equal(rowMeta(tr, { ...job, tells: "changed" }, clock), "Every day at 08:00 · Only tells you if it changed");
});

test("times ahead and behind are named by their calendar day", () => {
  assert.equal(upcomingText(tr, at(4, 18), clock), "today 18:00");
  assert.equal(upcomingText(tr, at(5, 8), clock), "tomorrow 08:00");
  assert.equal(upcomingText(tr, at(10, 20), clock), "Sun 20:00");
  assert.equal(upcomingText(tr, at(20, 8), clock), "20 Jan 08:00");
  assert.equal(pastText(tr, at(4, 8), clock), "Today 08:00");
  assert.equal(pastText(tr, at(3, 8), clock), "Yesterday 08:00");
  assert.equal(pastText(tr, Date.UTC(2026, 11, 25, 8, 12), clock), "25 Dec 09:12");
});

test("the next run, or why there is none", () => {
  const next = (patch, activeRun = null, hostMissing = false) => nextText(tr, { ...job, ...patch }, activeRun, hostMissing, clock);
  assert.equal(next({}), "Next tomorrow 08:00");
  assert.equal(next({ schedule: { kind: "every", minutes: 360 }, nextAt: now + 4 * 3_600_000 }), "Next in 4h");
  assert.equal(next({ schedule: { kind: "every", minutes: 30 }, nextAt: now + 24 * 60_000 + 10 }), "Next in 25 min");
  assert.equal(next({ schedule: { kind: "every", minutes: 1440 }, nextAt: at(5, 12) }), "Next tomorrow 12:00");
  assert.equal(next({ paused: true }), "Paused by you");
  assert.equal(next({ nextAt: null }), "Done");
  assert.equal(next({ nextAt: now - 1 }), "Due now");
  assert.equal(next({}, null, true), "Its computer is no longer linked");
  assert.equal(next({ paused: true }, { ...run, state: "running" }), "Running now");
  assert.equal(next({}, { ...run, state: "running", waiting: true }), "Waiting for your answer");
  assert.equal(next({}, { ...run, state: "starting", waiting: true }), "Waiting for its session");
});

test("the last run, as the row and the history word it", () => {
  assert.deepEqual(lastRunText(tr, null), { text: "Not run yet", failed: false });
  assert.deepEqual(lastRunText(tr, run), { text: "Last run worked", failed: false });
  assert.deepEqual(lastRunText(tr, { ...run, unchanged: true }), { text: "No change last time", failed: false });
  assert.deepEqual(lastRunText(tr, { ...run, state: "failed" }), { text: "Last run failed", failed: true });
  assert.deepEqual(lastRunText(tr, { ...run, state: "skipped" }), { text: "Skipped last time", failed: false });
  assert.equal(runMeta(tr, run, clock), "Today 08:00 · worked · 48s · $0.09");
  assert.equal(runMeta(tr, { ...run, late: true, manual: true }, clock), "Today 08:00 · ran late · 48s · $0.09 · started by you");
  assert.equal(runMeta(tr, { ...run, state: "skipped", result: "ompweb was off", cost: null }, clock), "Today 08:00 · skipped");
});

test("a run's state is said once: in its title when it has no result", () => {
  const active = { ...run, endedAt: null, cost: null, result: null };
  for (const [patch, title] of [
    [{ state: "running" }, "Running now"],
    [{ state: "running", waiting: true }, "Waiting for your answer"],
    [{ state: "starting", waiting: true }, "Waiting for its session"],
  ]) {
    assert.equal(runTitle(tr, { ...active, ...patch }), title);
    assert.equal(runMeta(tr, { ...active, ...patch }, clock), "Today 08:00");
  }
  assert.equal(runMeta(tr, { ...run, state: "failed", stopped: true, result: "Stopped by you" }, clock), "Today 08:00 · 48s · $0.09");
  assert.deepEqual(lastRunText(tr, { ...run, state: "failed", stopped: true }), { text: "Last run stopped", failed: false });
  assert.equal(runMeta(tr, { ...run, state: "failed", result: "Failed" }, clock), "Today 08:00 · 48s · $0.09");
  assert.equal(runMeta(tr, { ...run, unchanged: true, result: "No change" }, clock), "Today 08:00 · 48s · $0.09");
});

test("the limits read as one line", () => {
  assert.equal(stopsAfterText(tr, job), "15 min or $1.00");
  assert.equal(stopsAfterText(tr, { maxMinutes: null, maxCost: 2 }), "$2.00");
  assert.equal(stopsAfterText(tr, { maxMinutes: null, maxCost: null }), "No limit");
});

test("running rows come first, then by next run; paused and done last", () => {
  const row = (name, nextAt, extra) => ({ name, nextAt, running: false, idle: false, ...extra });
  const rows = [
    row("done", null, { idle: true }),
    row("later", 20),
    row("paused", 5, { idle: true }),
    row("running", 30, { running: true }),
    row("sooner", 10),
  ].sort(compareRows);
  assert.deepEqual(rows.map((item) => item.name), ["running", "sooner", "later", "paused", "done"]);
});

test("a wall time and its instant agree in a zone, across a clock change", () => {
  for (const [date, time] of [["2027-03-27", "08:00"], ["2027-03-28", "08:00"], ["2027-10-31", "23:30"], ["2027-01-01", "00:00"]]) {
    for (const timeZone of [zone, "Pacific/Kiritimati", "America/Los_Angeles"]) {
      assert.deepEqual(zonedDateTime(zonedInstant(date, time, timeZone), timeZone), { date, time }, `${date} ${time} ${timeZone}`);
    }
  }
  assert.equal(zonedInstant("", "08:00", zone), null);
  assert.equal(zonedInstant("2027-01-01", "", zone), null);
});
