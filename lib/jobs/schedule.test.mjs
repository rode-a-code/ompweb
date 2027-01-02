import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const { isTimeZone, nextRunAt } = await import("./schedule.ts");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const utc = (year, month, day, hour = 0, minute = 0, second = 0, ms = 0) => Date.UTC(year, month - 1, day, hour, minute, second, ms);

const formatters = new Map();
function localParts(timeZone, at) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, formatter);
  }
  const values = {};
  for (const part of formatter.formatToParts(new Date(at))) values[part.type] = part.value;
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second),
  };
}

const dateKey = (parts) => `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
const clock = (parts) => `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;

function offsetMinutes(timeZone, at) {
  const wholeSeconds = Math.floor(at / 1000) * 1000;
  const parts = localParts(timeZone, wholeSeconds);
  return (Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - wholeSeconds) / MINUTE;
}

function addDay(key) {
  const [year, month, day] = key.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day) + DAY);
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}-${String(next.getUTCDate()).padStart(2, "0")}`;
}

test("days: each weekday basis and combinations in UTC", () => {
  const after = utc(2027, 1, 6, 12, 0); // Wednesday
  const dates = {
    0: "2027-01-10",
    1: "2027-01-11",
    2: "2027-01-12",
    3: "2027-01-13",
    4: "2027-01-07",
    5: "2027-01-08",
    6: "2027-01-09",
  };
  for (let day = 0; day <= 6; day++) {
    const [year, month, date] = dates[day].split("-").map(Number);
    const schedule = { kind: "days", days: [day], time: "09:00" };
    assert.equal(nextRunAt(schedule, "UTC", after, 0), utc(year, month, date, 9, 0), `weekday ${day} at 09:00`);
    assert.equal(nextRunAt({ kind: "days", days: [day], time: "13:00" }, "UTC", after, 0),
      utc(day === 3 ? 2027 : year, day === 3 ? 1 : month, day === 3 ? 6 : date, 13, 0), `weekday ${day} at 13:00`);
  }

  assert.equal(nextRunAt({ kind: "days", days: [5, 1, 3], time: "09:00" }, "UTC", after, 0), utc(2027, 1, 8, 9, 0));
  assert.equal(nextRunAt({ kind: "days", days: [5, 1, 3], time: "13:00" }, "UTC", after, 0), utc(2027, 1, 6, 13, 0));
  assert.equal(nextRunAt({ kind: "days", days: [6, 0, 1, 2, 3, 4, 5], time: "13:00" }, "UTC", after, 0), utc(2027, 1, 6, 13, 0));

  // Strictly after: exactly on a slot moves to the next matching day.
  assert.equal(nextRunAt({ kind: "days", days: [3], time: "09:00" }, "UTC", utc(2027, 1, 6, 9, 0), 0), utc(2027, 1, 13, 9, 0));
  assert.equal(nextRunAt({ kind: "days", days: [6, 0, 1, 2, 3, 4, 5], time: "09:00" }, "UTC", utc(2027, 1, 6, 9, 0), 0), utc(2027, 1, 7, 9, 0));
  // Year boundary.
  assert.equal(nextRunAt({ kind: "days", days: [6], time: "09:00" }, "UTC", utc(2027, 12, 31, 10, 0), 0), utc(2028, 1, 1, 9, 0));
});

test("days: zones east and west of UTC, including half-hour and 30-minute DST zones", () => {
  const cases = [
    { zone: "Europe/Berlin", after: utc(2027, 1, 4, 7, 59), expected: utc(2027, 1, 4, 8, 0), localDate: "2027-01-04" },
    { zone: "Europe/Berlin", after: utc(2027, 7, 5, 6, 0), expected: utc(2027, 7, 5, 7, 0), localDate: "2027-07-05" },
    { zone: "Asia/Kolkata", after: utc(2027, 1, 4, 3, 0), expected: utc(2027, 1, 4, 3, 30), localDate: "2027-01-04" },
    { zone: "America/New_York", after: utc(2027, 1, 4, 13, 0), expected: utc(2027, 1, 4, 14, 0), localDate: "2027-01-04" },
    { zone: "America/New_York", after: utc(2027, 7, 5, 12, 0), expected: utc(2027, 7, 5, 13, 0), localDate: "2027-07-05" },
    { zone: "UTC", after: utc(2027, 1, 4, 8, 0), expected: utc(2027, 1, 4, 9, 0), localDate: "2027-01-04" },
    { zone: "Pacific/Auckland", after: utc(2027, 1, 3, 12, 0), expected: utc(2027, 1, 3, 20, 0), localDate: "2027-01-04" },
    { zone: "Pacific/Auckland", after: utc(2027, 7, 4, 12, 0), expected: utc(2027, 7, 4, 21, 0), localDate: "2027-07-05" },
    { zone: "Australia/Lord_Howe", after: utc(2027, 1, 3, 12, 0), expected: utc(2027, 1, 3, 22, 0), localDate: "2027-01-04" },
    { zone: "Australia/Lord_Howe", after: utc(2027, 7, 4, 12, 0), expected: utc(2027, 7, 4, 22, 30), localDate: "2027-07-05" },
  ];
  for (const { zone, after, expected, localDate } of cases) {
    const schedule = { kind: "days", days: [1], time: "09:00" };
    assert.equal(nextRunAt(schedule, zone, after, 0), expected, `${zone} ${localDate}`);
    const parts = localParts(zone, expected);
    assert.equal(dateKey(parts), localDate);
    assert.equal(clock(parts), "09:00");
    assert.equal(nextRunAt(schedule, zone, expected, 0), expected + 7 * DAY, `${zone} exactly on the slot`);
  }
});

test("days: Berlin spring 2027, 02:30 does not exist and runs at the first moment after the gap", () => {
  const schedule = { kind: "days", days: [0], time: "02:30" };
  const spring = utc(2027, 3, 28, 1, 0); // 03:00 CEST, the transition instant
  assert.equal(nextRunAt(schedule, "Europe/Berlin", utc(2027, 3, 27, 12, 0), 0), spring);
  assert.equal(nextRunAt(schedule, "Europe/Berlin", utc(2027, 3, 28, 0, 59), 0), spring);
  const parts = localParts("Europe/Berlin", spring);
  assert.equal(dateKey(parts), "2027-03-28");
  assert.equal(clock(parts), "03:00");

  // Exactly on the slot and afterwards: the next Sunday, at 02:30 CEST.
  assert.equal(nextRunAt(schedule, "Europe/Berlin", spring, 0), utc(2027, 4, 4, 0, 30));
  assert.equal(nextRunAt(schedule, "Europe/Berlin", spring + 1, 0), utc(2027, 4, 4, 0, 30));
  assert.equal(clock(localParts("Europe/Berlin", utc(2027, 4, 4, 0, 30))), "02:30");
  // The day before is an ordinary 02:30 CET.
  assert.equal(nextRunAt(schedule, "Europe/Berlin", utc(2027, 3, 20, 12, 0), 0), utc(2027, 3, 21, 1, 30));
});

test("days: Berlin autumn 2027, 02:30 exists twice and runs once, the first time", () => {
  const schedule = { kind: "days", days: [0], time: "02:30" };
  const first = utc(2027, 10, 31, 0, 30); // 02:30 CEST
  const second = utc(2027, 10, 31, 1, 30); // 02:30 CET
  assert.equal(clock(localParts("Europe/Berlin", first)), "02:30");
  assert.equal(clock(localParts("Europe/Berlin", second)), "02:30");
  assert.equal(localParts("Europe/Berlin", first).hour, 2);
  assert.equal(localParts("Europe/Berlin", second).hour, 2);

  assert.equal(nextRunAt(schedule, "Europe/Berlin", utc(2027, 10, 30, 12, 0), 0), first);
  const nextSunday = utc(2027, 11, 7, 1, 30);
  for (const after of [first, utc(2027, 10, 31, 0, 45), utc(2027, 10, 31, 1, 0), second]) {
    assert.equal(nextRunAt(schedule, "Europe/Berlin", after, 0), nextSunday, `after ${new Date(after).toISOString()}`);
  }
  assert.equal(clock(localParts("Europe/Berlin", nextSunday)), "02:30");

  // An every-day schedule also skips the second 02:30 on 31 October.
  const daily = { kind: "days", days: [0, 1, 2, 3, 4, 5, 6], time: "02:30" };
  assert.equal(nextRunAt(daily, "Europe/Berlin", first, 0), utc(2027, 11, 1, 1, 30));
  assert.equal(nextRunAt(daily, "Europe/Berlin", utc(2027, 10, 31, 0, 45), 0), utc(2027, 11, 1, 1, 30));
  assert.equal(nextRunAt(daily, "Europe/Berlin", second, 0), utc(2027, 11, 1, 1, 30));
});

test("days: Australia/Lord_Howe 30-minute DST gap and repeat", () => {
  // Spring: 02:00 jumps to 02:30 on 2027-10-03.
  const springSchedule = { kind: "days", days: [0], time: "02:15" };
  const transition = utc(2027, 10, 2, 15, 30);
  assert.equal(localParts("Australia/Lord_Howe", transition).hour, 2);
  assert.equal(localParts("Australia/Lord_Howe", transition).minute, 30);
  assert.equal(nextRunAt(springSchedule, "Australia/Lord_Howe", utc(2027, 10, 2, 15, 0), 0), transition);
  assert.equal(nextRunAt(springSchedule, "Australia/Lord_Howe", transition, 0), utc(2027, 10, 9, 15, 15));
  assert.equal(clock(localParts("Australia/Lord_Howe", utc(2027, 10, 9, 15, 15))), "02:15");

  // The 02:30 itself starts the existing side of the gap.
  assert.equal(nextRunAt({ kind: "days", days: [0], time: "02:30" }, "Australia/Lord_Howe", utc(2027, 10, 2, 15, 0), 0), transition);

  // Autumn: 02:00 goes back to 01:30 on 2027-04-04, so 01:45 happens twice.
  const repeatSchedule = { kind: "days", days: [0], time: "01:45" };
  const first = utc(2027, 4, 3, 14, 45);
  const second = utc(2027, 4, 3, 15, 15);
  assert.equal(clock(localParts("Australia/Lord_Howe", first)), "01:45");
  assert.equal(clock(localParts("Australia/Lord_Howe", second)), "01:45");
  const nextWeek = utc(2027, 4, 10, 15, 15);
  assert.equal(nextRunAt(repeatSchedule, "Australia/Lord_Howe", utc(2027, 4, 3, 12, 0), 0), first);
  for (const after of [first, utc(2027, 4, 3, 14, 50), utc(2027, 4, 3, 15, 0), second]) {
    assert.equal(nextRunAt(repeatSchedule, "Australia/Lord_Howe", after, 0), nextWeek, `after ${new Date(after).toISOString()}`);
  }
});

test("every: anchor in the past, anchor in the future, and exact slots", () => {
  const anchor = utc(2027, 1, 1, 0, 0);
  const schedule = { kind: "every", minutes: 15 };
  assert.equal(nextRunAt(schedule, "UTC", anchor, anchor), anchor + 15 * MINUTE);
  assert.equal(nextRunAt(schedule, "UTC", anchor + 67.5 * MINUTE, anchor), anchor + 75 * MINUTE);
  assert.equal(nextRunAt(schedule, "UTC", anchor + 75 * MINUTE, anchor), anchor + 90 * MINUTE, "exactly on a slot");

  const futureAnchor = utc(2027, 6, 1, 12, 0);
  assert.equal(nextRunAt({ kind: "every", minutes: 60 }, "UTC", utc(2027, 1, 1, 0, 0), futureAnchor), futureAnchor, "never before the anchor");
  assert.equal(nextRunAt({ kind: "every", minutes: 60 }, "UTC", futureAnchor - 1, futureAnchor), futureAnchor);
  assert.equal(nextRunAt({ kind: "every", minutes: 60 }, "UTC", futureAnchor, futureAnchor), futureAnchor + HOUR);
  assert.equal(nextRunAt({ kind: "every", minutes: 5 }, "UTC", futureAnchor - 10 * DAY, futureAnchor), futureAnchor);

  assert.equal(nextRunAt({ kind: "every", minutes: 10080 }, "UTC", anchor, anchor), anchor + 7 * DAY);
});

test("once: future and past, strictly after", () => {
  const at = utc(2027, 5, 1, 10, 0);
  assert.equal(nextRunAt({ kind: "once", at }, "UTC", at - 1, 0), at);
  assert.equal(nextRunAt({ kind: "once", at }, "UTC", at - DAY, 0), at, "after does not matter for once future");
  assert.equal(nextRunAt({ kind: "once", at }, "UTC", at, 0), null, "not strictly after");
  assert.equal(nextRunAt({ kind: "once", at }, "UTC", at + 1, 0), null);
});

test("the result does not depend on the process time zone", () => {
  const script = `
    const { nextRunAt } = await import(${JSON.stringify(new URL("./schedule.ts", import.meta.url).href)});
    const out = [
      nextRunAt({ kind: "days", days: [0], time: "02:30" }, "Europe/Berlin", Date.UTC(2027, 2, 27, 12, 0), 0),
      nextRunAt({ kind: "days", days: [0], time: "02:30" }, "Europe/Berlin", Date.UTC(2027, 9, 30, 12, 0), 0),
      nextRunAt({ kind: "days", days: [1], time: "09:00" }, "Pacific/Auckland", Date.UTC(2027, 0, 1, 0, 0), 0),
      nextRunAt({ kind: "days", days: [1], time: "09:00" }, "Asia/Kolkata", Date.UTC(2027, 0, 4, 3, 0), 0),
    ];
    console.log(JSON.stringify(out));
  `;
  const expected = JSON.stringify([
    utc(2027, 3, 28, 1, 0),
    utc(2027, 10, 31, 0, 30),
    utc(2027, 1, 3, 20, 0),
    utc(2027, 1, 4, 3, 30),
  ]);
  for (const timeZone of ["UTC", "Pacific/Kiritimati", "America/Los_Angeles"]) {
    const run = spawnSync(process.execPath, ["-e", script], { env: { ...process.env, TZ: timeZone }, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), expected, `TZ=${timeZone}`);
  }
});

test("two years of daily runs: one per local day, strictly increasing, set time except gap days", () => {
  const zones = ["Europe/Berlin", "America/New_York", "Australia/Lord_Howe"];
  const schedule = { kind: "days", days: [0, 1, 2, 3, 4, 5, 6], time: "02:15" };
  const start = utc(2026, 12, 31, 12, 0);
  for (const zone of zones) {
    let after = start;
    let expectedDay = "2027-01-01";
    let gapDays = 0;
    let count = 0;
    while (expectedDay <= "2028-12-31") {
      const at = nextRunAt(schedule, zone, after, after);
      assert.notEqual(at, null, `${zone} ${expectedDay}`);
      assert.ok(at > after, `${zone} strictly increasing at ${expectedDay}`);
      const parts = localParts(zone, at);
      assert.equal(dateKey(parts), expectedDay, `${zone} one per local day`);
      const localMinutes = parts.hour * 60 + parts.minute;
      if (localMinutes === 2 * 60 + 15) {
        // Set time.
      } else {
        gapDays++;
        assert.ok(localMinutes > 135 && localMinutes <= 195, `${zone} gap day runs just after the gap, got ${clock(parts)}`);
        assert.notEqual(offsetMinutes(zone, at), offsetMinutes(zone, at - 1), `${zone} gap day is the transition instant`);
      }
      after = at;
      expectedDay = addDay(expectedDay);
      count++;
    }
    assert.equal(count, 731, `${zone} two full years`);
    assert.equal(gapDays, 2, `${zone} one gap day per year`);
  }
});

test("isTimeZone accepts IANA names and rejects everything else", () => {
  for (const zone of ["Europe/Berlin", "Asia/Kolkata", "America/New_York", "UTC", "Pacific/Auckland", "Australia/Lord_Howe", "Etc/UTC", "America/Argentina/Buenos_Aires"]) {
    assert.equal(isTimeZone(zone), true, zone);
  }
  for (const bad of ["", " ", "Europe/ Berlin", "Mars/Phobos", "Europe/Berlinn", "+02:00", "-05:00", "UTC+02:00", "Europe/Berlin ", " Europe/Berlin", null, undefined, 0, {}, ["UTC"]]) {
    assert.equal(isTimeZone(bad), false, String(bad));
  }
});
