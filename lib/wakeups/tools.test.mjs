import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dir = mkdtempSync(join(tmpdir(), "omp-wakeups-tools-"));
const previousDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = dir;

const tools = await import("./tools.ts");
const { CLAIM_MS, MAX_PENDING_PER_SESSION, MAX_SENT_PER_DAY, addWakeup, claimWakeup, closeWakeupStore, listPendingWakeups, markWakeupSent } = await import("./store.ts");
const { WAKEUP_TOOL_NAMES, executeWakeupTool, formatIn, parseAt, parseIn } = tools;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Wednesday 2026-12-30, 19:31:00 in this machine's zone. */
const NOW = new Date(2026, 11, 30, 19, 31, 0).getTime();
const local = (year, month, day, hour = 0, minute = 0, second = 0, ms = 0) => new Date(year, month - 1, day, hour, minute, second, ms).getTime();

const setAgentToolsOnDisk = (enabled) => writeFileSync(join(dir, "omp-web-settings.json"), JSON.stringify({ agentToolsEnabled: enabled }), "utf8");

/** A fresh store with Agent tools on, and the calling session's context. */
function setup(t, { toolsEnabled = true, ctx = {} } = {}) {
  closeWakeupStore();
  rmSync(join(dir, "omp-web"), { recursive: true, force: true });
  setAgentToolsOnDisk(toolsEnabled);
  t.after(closeWakeupStore);
  return { sourceSessionId: "s1", sourceRequestId: "request-1", sourceHostId: "local", ...ctx };
}

test.after(() => {
  closeWakeupStore();
  if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousDir;
  rmSync(dir, { recursive: true, force: true });
});

test("the two tools, and the start of wake_me's description, are what omp shows", () => {
  assert.deepEqual([...WAKEUP_TOOL_NAMES].sort(), ["cancel_wakeup", "wake_me"]);
  const [wake, cancel] = tools.WAKEUP_TOOL_DEFINITIONS;
  assert.equal(wake.name, "wake_me");
  assert.ok(wake.description.startsWith("Wake this session later with a note to yourself: the only timer that outlives your turn (a background `sleep` dies when omp-web stops the idle session). At that time omp-web sends the note as a new turn, starting the session again if it was stopped. Use it whenever you tell the user you will check, retry or continue something later, such as after a quota reset; never promise a later check without it. The user sees it in the chat and can cancel it or trigger it now. Their messages before then do not cancel it: cancel it with cancel_wakeup when it is no longer needed."));
  assert.deepEqual(wake.parameters.required, ["note"]);
  assert.deepEqual(Object.keys(wake.parameters.properties).sort(), ["at", "in", "note"]);
  assert.equal(cancel.name, "cancel_wakeup");
  assert.deepEqual(Object.keys(cancel.parameters.properties), ["id"]);
  assert.equal(cancel.parameters.required, undefined);
});

test("in: 45m, 2h30m, 1d and the like, and nothing else", () => {
  assert.equal(parseIn("45m"), 45 * MINUTE);
  assert.equal(parseIn("2h30m"), 2 * HOUR + 30 * MINUTE);
  assert.equal(parseIn("1d"), DAY);
  assert.equal(parseIn("1d 2h"), DAY + 2 * HOUR);
  assert.equal(parseIn(" 1d  2 h 15 m "), DAY + 2 * HOUR + 15 * MINUTE);
  assert.equal(parseIn("0m"), 0);
  for (const bad of ["", "  ", "30", "h", "1.5h", "-5m", "5M", "1y", "2h ago", "1d1d", "0x10m"]) {
    assert.throws(() => parseIn(bad), /"in" must be a duration like 45m, 2h30m or 1d/, bad);
  }
});

test("in the result reads as the two most significant units", () => {
  assert.equal(formatIn(4 * HOUR + 19 * MINUTE), "4h 19m");
  assert.equal(formatIn(DAY + 2 * HOUR), "1d 2h");
  assert.equal(formatIn(45 * MINUTE), "45m");
  assert.equal(formatIn(60 * MINUTE), "1h");
  assert.equal(formatIn(DAY), "1d");
  assert.equal(formatIn(366 * DAY), "366d");
  assert.equal(formatIn(3 * HOUR + 59 * MINUTE + 59_000), "3h 59m");
});

test("at: a clock time is today's occurrence, else tomorrow's by the calendar", () => {
  assert.equal(parseAt("23:50", NOW, { local: true }), local(2026, 12, 30, 23, 50));
  assert.equal(parseAt("9:05", NOW, { local: true }), local(2026, 12, 31, 9, 5));
  assert.equal(parseAt("19:32", NOW, { local: true }), local(2026, 12, 30, 19, 32), "exactly a minute ahead is allowed");
  // 23:59:30 asking for 00:05: tomorrow by the calendar, which a month or year boundary does not disturb either.
  const lateEvening = local(2026, 12, 31, 23, 59, 30);
  assert.equal(parseAt("00:05", lateEvening, { local: true }), local(2027, 1, 1, 0, 5));
});

test("at: less than a minute ahead, the past, or the current clock minute is an error that names the server's time", () => {
  const at = (raw, now = NOW) => parseAt(raw, now, { local: true });
  assert.throws(() => at("19:31", NOW + 20_000), /"at" \(19:31\) is the server's current minute, so the next one would be tomorrow\. The server's time is now .+; give a later time, a date, or use "in"/);
  assert.throws(() => at("19:32", NOW + 30_000), /"at" is less than a minute ahead or in the past\. The server's time is now .+/);
  assert.equal(at("19:00"), local(2026, 12, 31, 19, 0), "a clock time already gone today is tomorrow's");
  assert.throws(() => at("2026-12-01T10:00"), /"at" is less than a minute ahead or in the past\. The server's time is now .+/);
  assert.throws(() => at("2026-12-30T19:31"), /less than a minute ahead or in the past/, "the current minute by date too");
  assert.throws(() => at("2026-12-30T19:30:59"), /less than a minute ahead/);
  assert.ok(formatIn(parseAt("19:32", NOW, { local: true }) - NOW) === "1m");
});

test("at: a local date and time, with or without seconds, with T or a space", () => {
  assert.equal(parseAt("2027-01-02T09:00", NOW, { local: true }), local(2027, 1, 2, 9, 0));
  assert.equal(parseAt("2027-01-02 09:00", NOW, { local: true }), local(2027, 1, 2, 9, 0));
  assert.equal(parseAt("2027-01-02T09:00:30", NOW, { local: true }), local(2027, 1, 2, 9, 0, 30));
  assert.equal(parseAt("2027-01-02T09:00:30.250", NOW, { local: true }), local(2027, 1, 2, 9, 0, 30, 250));
  assert.equal(parseAt("2027-01-02T09:00:30.250136", NOW, { local: true }), local(2027, 1, 2, 9, 0, 30, 250), "sub-millisecond digits are rounded away");
  assert.equal(parseAt("2027-01-02T09:00:30.2504Z", NOW, { local: true }), Date.UTC(2027, 0, 2, 9, 0, 30, 250));
});

test("at: an offset or Z makes it exact, for sessions on any host", () => {
  const utc = (year, month, day, hour, minute, second = 0, ms = 0) => Date.UTC(year, month - 1, day, hour, minute, second, ms);
  assert.equal(parseAt("2027-01-02T09:00+02:00", NOW, { local: true }), utc(2027, 1, 2, 9, 0) - 2 * HOUR);
  assert.equal(parseAt("2027-01-02T09:00-05:30", NOW, { local: true }), utc(2027, 1, 2, 9, 0) + 5 * HOUR + 30 * MINUTE);
  assert.equal(parseAt("2027-01-02T07:00Z", NOW, { local: true }), utc(2027, 1, 2, 7, 0));
  assert.equal(parseAt("2027-01-02T07:00:15.5Z", NOW, { local: true }), utc(2027, 1, 2, 7, 0, 15, 500));
  assert.equal(parseAt("2027-01-02T09:00+02:00", NOW, { local: false }), utc(2027, 1, 2, 9, 0) - 2 * HOUR);
  assert.equal(parseAt("2027-01-02T07:00Z", NOW, { local: false }), utc(2027, 1, 2, 7, 0));
});

test("at: strict. Dates that do not exist, clocks that do not exist, a date alone and words are errors", () => {
  const at = (raw) => parseAt(raw, NOW, { local: true });
  for (const bad of ["2027-02-30T10:00", "2027-13-01T10:00", "2027-00-10T10:00", "2027-01-00T10:00", "2027-01-32T10:00", "2028-02-30T10:00", "2027-04-31T10:00",
    "2027-01-02T24:00", "2027-01-02T10:60", "2027-01-02T10:00:60", "2027-01-02T10:00:59.5"]) {
    assert.throws(() => at(bad), /"at" is not a valid date and time: /, bad);
  }
  assert.throws(() => at("25:00"), /"at" is not a clock time: 25:00/);
  assert.throws(() => at("23:5"), /must be a clock time/);
  assert.throws(() => at("23:50:00"), /must be a clock time/, "a clock time is hours and minutes; seconds want a date");
  for (const bad of ["2027-01-02", "2027-01-02T09", "tomorrow", "9am", "2027/01/02 09:00", "2027-01-02T09:00+0200", "2027-01-02T09:00 UTC", "2027-01-02T10:00:00.1234567890", "99999-01-02T10:00", ""]) {
    assert.throws(() => at(bad), /"at" must be a clock time \(23:50\), a local date and time \(2027-01-02T09:00\), or one with an offset \(2027-01-02T09:00\+02:00\) or Z \(2027-01-02T07:00Z\)\. A date alone names no time\./, bad);
  }
  for (const bad of ["2027-01-02T09:00+15:00", "2027-01-02T09:00+02:60", "2027-01-02T09:00+2:00", "2027-01-02T09:00+0200", "2027-01-02T09:00-99:30"]) {
    assert.throws(() => at(bad), /not a valid date and time|must be a clock time/, bad);
  }
  // The same instant by calendar that Date.parse would quietly accept.
  assert.equal(Number.isNaN(Date.parse("2027-02-30T10:00")), false, "Date.parse accepts 2027-02-30; the tool does not");
});

test("at: 1 minute to 366 days ahead, to the second", () => {
  const at = (raw, now = NOW) => parseAt(raw, now, { local: true });
  const pad = (n) => String(n).padStart(2, "0");
  const zoned = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
  assert.equal(at(zoned(new Date(NOW + 366 * DAY))), NOW + 366 * DAY, "366 days to the second is allowed");
  assert.throws(() => at(zoned(new Date(NOW + 366 * DAY + 1000))), /"at" is more than 366 days ahead\. The server's time is now .+/);
  assert.throws(() => at(zoned(new Date(NOW + MINUTE - 1000))), /"at" is less than a minute ahead or in the past\. The server's time is now .+/);
  assert.equal(at(zoned(new Date(NOW + MINUTE))), NOW + MINUTE);
});

test("at: for a session on another host, forms without an offset are refused and point to in", () => {
  for (const raw of ["23:50", "2027-01-02T09:00"]) {
    assert.throws(() => parseAt(raw, NOW, { local: false }), /This session runs on another host, so omp-web does not know its time zone: use "in" \(for example "2h"\), or give "at" with its offset \(2027-01-02T09:00\+02:00 or 2027-01-02T07:00Z\)\./, raw);
  }
});

test("in: spaces around a unit are fine, a space inside a number is not", () => {
  assert.equal(parseIn(" 2 h 30 m "), 2 * HOUR + 30 * MINUTE);
  assert.equal(parseIn("1 d 2h"), DAY + 2 * HOUR);
  for (const bad of ["4 5m", "45 m 1", "1 0d", "2h 3 0m"]) {
    assert.throws(() => parseIn(bad), /must be a duration like 45m, 2h30m or 1d/, bad);
  }
});

test("at: a clock time a DST change skips or doubles resolves to one valid future time, whatever this machine's zone", () => {
  // Europe/Prague: 2027-03-28 02:00 -> 03:00 (02:30 does not exist), 2027-10-31 03:00 -> 02:00 (02:30 comes twice).
  // The zone is fixed for a child process, so the test means the same on any machine.
  const child = spawnSync(process.execPath, ["-e", `
    const { parseAt } = await import(${JSON.stringify(new URL("./tools.ts", import.meta.url).href)});
    const local = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
    const clock = (at) => new Date(at).toISOString().slice(11, 16) + "Z";
    const attempt = (raw, now) => { try { return parseAt(raw, now, { local: true }); } catch (error) { return "error: " + error.message.slice(0, 40); } };
    const skippedAt = local(2027, 3, 28, 1, 30);
    const skippedLater = local(2027, 3, 28, 10, 0);
    const doubledAt = local(2027, 10, 31, 1, 30);
    // 02:10 the second time round: an hour after the first 02:10, the clock was put back to 02:00.
    const secondPass = local(2027, 10, 31, 2, 10) + 60 * 60 * 1000;
    const before = local(2027, 3, 27, 12, 30);
    console.log(JSON.stringify({
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      // 02:30 does not exist that day: the local constructor lands on 03:30, one valid instant an hour on.
      skippedAt0130: { minutesAhead: (attempt("02:30", skippedAt) - skippedAt) / 60000, clock: clock(attempt("02:30", skippedAt)) },
      // Asked after the fact (10:00): the next day's real 02:30, not 03:30 the next day.
      skippedAt1000: { date: new Date(attempt("02:30", skippedLater)).getDate(), clock: clock(attempt("02:30", skippedLater)) },
      // 02:30 comes twice: asked before both, the first (+02:00).
      doubled0130: { clock: clock(attempt("02:30", doubledAt)), minutesAhead: (attempt("02:30", doubledAt) - doubledAt) / 60000 },
      // Asked in the second pass at 02:10: the first is past, the second is 20 minutes away and must be taken.
      doubledSecondPass: { minutesAhead: (attempt("02:30", secondPass) - secondPass) / 60000, clock: clock(attempt("02:30", secondPass)) },
      datedSecondPass: { minutesAhead: (attempt("2027-10-31T02:30", secondPass) - secondPass) / 60000, clock: clock(attempt("2027-10-31T02:30", secondPass)) },
      currentMinuteSecondPass: (() => { try { parseAt("02:10", secondPass, { local: true }); return "accepted"; } catch (error) { return error.message.includes("current minute") ? "current minute" : "other error: " + error.message; } })(),
      // A day later is a calendar day: 22.5 hours for 23.5 hours of clock across the spring change (24 h would land on 13:00).
      dayLater: { sameClock: new Date(attempt("12:00", before)).getHours() === 12 && new Date(attempt("12:00", before)).getMinutes() === 0, date: new Date(attempt("12:00", before)).getDate(), hoursAhead: (attempt("12:00", before) - before) / 3600000 },
    }));
  `], { env: { ...process.env, TZ: "Europe/Prague" }, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), {
    zone: "Europe/Prague",
    skippedAt0130: { minutesAhead: 60, clock: "01:30Z" },
    skippedAt1000: { date: 29, clock: "00:30Z" },
    doubled0130: { clock: "00:30Z", minutesAhead: 60 },
    doubledSecondPass: { minutesAhead: 20, clock: "01:30Z" },
    datedSecondPass: { minutesAhead: 20, clock: "01:30Z" },
    currentMinuteSecondPass: "current minute",
    dayLater: { sameClock: true, date: 28, hoursAhead: 22.5 },
  });
});

test("wake_me with in: the result, the stored row and its caller", async (t) => {
  const ctx = setup(t, { ctx: { advisorSpawned: true } });
  const result = await executeWakeupTool("wake_me", { in: "2h30m", note: "  Check the deploy.  " }, ctx, NOW);
  const [stored] = listPendingWakeups("s1");
  assert.deepEqual(result, {
    id: stored.id,
    wakesAt: tools.formatLocalIso(NOW + 2 * HOUR + 30 * MINUTE),
    in: "2h 30m",
    pending: [{ id: stored.id, wakesAt: tools.formatLocalIso(NOW + 2 * HOUR + 30 * MINUTE), note: "Check the deploy." }],
  });
  assert.equal(stored.dueAt, NOW + 2 * HOUR + 30 * MINUTE);
  assert.equal(stored.createdAt, NOW);
  assert.equal(stored.note, "Check the deploy.", "trimmed");
  assert.equal(stored.requestId, "request-1");
  assert.equal(stored.advisor, 1);
  assert.equal(stored.early, false);
  const unknown = setup(t, { ctx: { sourceSessionId: "s2" } });
  const second = await executeWakeupTool("wake_me", { in: "1d", note: "n" }, unknown, NOW);
  assert.equal(listPendingWakeups("s2")[0].advisor, null, "an unknown advisor flag is kept unknown, not false");
  assert.equal(second.in, "1d");
});

test("wake_me with at, for this machine and for a session on another host", async (t) => {
  const ctx = setup(t);
  const tonight = await executeWakeupTool("wake_me", { at: "23:50", note: "n" }, ctx, NOW);
  assert.equal(tonight.wakesAt, tools.formatLocalIso(local(2026, 12, 30, 23, 50)));
  assert.equal(tonight.in, "4h 19m");
  ctx.sourceRequestId = "request-2";
  const remote = await executeWakeupTool("wake_me", { at: "2027-01-02T09:00+02:00", note: "n" }, { ...ctx, sourceHostId: "worker-1" }, NOW);
  assert.equal(listPendingWakeups("s1")[1].dueAt, Date.UTC(2027, 0, 2, 9, 0) - 2 * HOUR);
  assert.equal(remote.wakesAt, tools.formatLocalIso(Date.UTC(2027, 0, 2, 9, 0) - 2 * HOUR));
  ctx.sourceRequestId = "request-3";
  await assert.rejects(
    () => executeWakeupTool("wake_me", { at: "23:50", note: "n" }, { ...ctx, sourceHostId: "worker-1" }, NOW),
    /This session runs on another host/,
  );
  assert.equal(listPendingWakeups("s1").length, 2, "nothing was stored");
});

test("wake_me validates its arguments and never stores anything on an error", async (t) => {
  const ctx = setup(t);
  const wake = (args, context = ctx) => executeWakeupTool("wake_me", args, context, NOW);
  await assert.rejects(() => wake({ note: "n" }), /Give exactly one of agent tool arguments "in" and "at"\./);
  await assert.rejects(() => wake({ in: "1h", at: "23:50", note: "n" }), /exactly one/);
  await assert.rejects(() => wake({ in: "1h" }), /Agent tool argument "note" is required and must be a non-empty string\./);
  await assert.rejects(() => wake({ in: "1h", note: "   " }), /"note" is required/);
  await assert.rejects(() => wake({ in: "1h", note: 42 }), /"note" is required/);
  await assert.rejects(() => wake({ in: "1h", note: "x".repeat(tools.MAX_NOTE_CHARS + 1) }), /Agent tool argument "note" exceeds 4000 characters\./);
  ctx.sourceRequestId = "request-2";
  assert.equal((await wake({ in: "1h", note: `  ${"x".repeat(4000)}  ` })).pending.length, 1, "4000 after trimming");
  const storedSoFar = () => assert.deepEqual(listPendingWakeups("s1").map((wakeup) => wakeup.requestId), ["request-2"]);
  ctx.sourceRequestId = "request-3";
  await assert.rejects(() => wake({ in: "30s", note: "n" }), /"in" must be a duration/);
  await assert.rejects(() => wake({ in: "0m", note: "n" }), /"in" must be at least a minute\. The server's time is now .+/);
  await assert.rejects(() => wake({ in: "367d", note: "n" }), /"in" must be at most 366 days\. The server's time is now .+/);
  await assert.rejects(() => wake({ at: "2027-02-30T10:00", note: "n" }), /not a valid date and time/);
  await assert.rejects(() => wake({ at: "19:31", note: "n" }), /is the server's current minute/);
  await assert.rejects(() => wake({ in: 7200000, note: "n" }), /Agent tool argument "in" is required and must be a non-empty string\./);
  storedSoFar();
  ctx.sourceRequestId = "request-4";
  const edge = await wake({ in: "366d", note: "n" });
  assert.equal(edge.in, "366d");
  ctx.sourceRequestId = "request-5";
  assert.equal((await wake({ in: "59m", note: "n" })).in, "59m", "59m is above the floor of one minute");
  assert.deepEqual(listPendingWakeups("s1").map((wakeup) => wakeup.requestId), ["request-5", "request-2", "request-4"], "soonest first");
});

test("a replayed call answers its wake-up before anything else is read", async (t) => {
  const ctx = setup(t);
  const first = await executeWakeupTool("wake_me", { in: "1h", note: "n" }, ctx, NOW);
  const replay = await executeWakeupTool("wake_me", { in: "2h", at: "broken", note: "changed" }, ctx, NOW + 5 * MINUTE);
  assert.equal(replay.id, first.id);
  assert.equal(replay.wakesAt, first.wakesAt, "the original time");
  assert.equal(replay.in, "55m");
  assert.equal(replay.pending.length, 1);
  assert.equal(listPendingWakeups("s1").length, 1);
  // Replayed long after its time (omp restarted hours later): the original time, and never a negative "in".
  const overdue = await executeWakeupTool("wake_me", { in: "1h", note: "n" }, ctx, NOW + 3 * HOUR);
  assert.equal(overdue.id, first.id);
  assert.equal(overdue.wakesAt, first.wakesAt);
  assert.equal(overdue.in, "0m");
  assert.equal(formatIn(-5 * MINUTE), "0m");
  const elsewhere = await executeWakeupTool("wake_me", { in: "1h", note: "n" }, { ...ctx, sourceSessionId: "s2" }, NOW);
  assert.notEqual(elsewhere.id, first.id, "another session's call of the same id is its own");
  // Cancelled, the wake-up no longer answers: a call after that makes a new one.
  await executeWakeupTool("cancel_wakeup", { id: first.id }, ctx, NOW);
  const again = await executeWakeupTool("wake_me", { in: "1h", note: "n" }, ctx, NOW);
  assert.notEqual(again.id, first.id);
});

test("limits: 10 pending per session, then 48 sent in 24 h", async (t) => {
  const ctx = setup(t);
  assert.equal(MAX_PENDING_PER_SESSION, 10);
  for (let n = 1; n <= 10; n++) await executeWakeupTool("wake_me", { in: `${n + 1}h`, note: "n" }, { ...ctx, sourceRequestId: `p${n}` }, NOW);
  await assert.rejects(
    () => executeWakeupTool("wake_me", { in: "1h", note: "n" }, { ...ctx, sourceRequestId: "p11" }, NOW),
    new RegExp(`^Error: This session already has ${MAX_PENDING_PER_SESSION} pending wake-ups, its limit\\. Cancel one with cancel_wakeup first\\.$`),
  );
  const other = await executeWakeupTool("wake_me", { in: "1h", note: "n" }, { ...ctx, sourceSessionId: "s2", sourceRequestId: "p11" }, NOW);
  assert.equal(other.pending.length, 1, "another session is not affected");
  for (const { id } of listPendingWakeups("s1")) markWakeupSent(id, NOW);
  assert.equal(MAX_SENT_PER_DAY, 48);
  for (let n = 1; n <= MAX_SENT_PER_DAY - 10; n++) {
    const sent = await executeWakeupTool("wake_me", { in: "1h", note: "n" }, { ...ctx, sourceRequestId: `s${n}` }, NOW + n);
    assert.equal(markWakeupSent(sent.id, NOW + 100), true);
  }
  await assert.rejects(
    () => executeWakeupTool("wake_me", { in: "1h", note: "n" }, { ...ctx, sourceRequestId: "s49" }, NOW + 200),
    new RegExp(`^Error: This session has already had ${MAX_SENT_PER_DAY} wake-ups in the last 24 hours, its limit\\. omp-web refuses new ones until one of them is older than 24 hours\\.$`),
  );
  assert.equal(listPendingWakeups("s1").length, 0);
  const later = await executeWakeupTool("wake_me", { in: "1h", note: "n" }, { ...ctx, sourceRequestId: "s49" }, NOW + DAY + 300);
  assert.equal(later.pending.length, 1, "24 hours later the first of them no longer counts");
});

test("cancel_wakeup cancels one of this session's wake-ups, or lists them without an id", async (t) => {
  const ctx = setup(t);
  const a = await executeWakeupTool("wake_me", { in: "3h", note: "third" }, { ...ctx, sourceRequestId: "a" }, NOW);
  const b = await executeWakeupTool("wake_me", { in: "1h", note: "first" }, { ...ctx, sourceRequestId: "b" }, NOW);
  const c = await executeWakeupTool("wake_me", { in: "2h", note: "second" }, { ...ctx, sourceRequestId: "c" }, NOW);
  const list = await executeWakeupTool("cancel_wakeup", {}, ctx, NOW);
  assert.deepEqual(list, {
    cancelled: false,
    pending: [
      { id: b.id, wakesAt: tools.formatLocalIso(NOW + HOUR), note: "first" },
      { id: c.id, wakesAt: tools.formatLocalIso(NOW + 2 * HOUR), note: "second" },
      { id: a.id, wakesAt: tools.formatLocalIso(NOW + 3 * HOUR), note: "third" },
    ],
  });
  assert.equal((await executeWakeupTool("cancel_wakeup", { id: null }, ctx, NOW)).cancelled, false);
  const cancelled = await executeWakeupTool("cancel_wakeup", { id: c.id }, ctx, NOW);
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(cancelled.pending.map((wakeup) => wakeup.id), [b.id, a.id]);
  assert.deepEqual(listPendingWakeups("s1").map((wakeup) => wakeup.id), [b.id, a.id]);
  await assert.rejects(() => executeWakeupTool("cancel_wakeup", { id: c.id }, ctx, NOW), /Error: This session has no pending wake-up .*$/);
  await assert.rejects(() => executeWakeupTool("cancel_wakeup", { id: "no-such-id" }, ctx, NOW), /Error: This session has no pending wake-up no-such-id\.$/);
  await assert.rejects(() => executeWakeupTool("cancel_wakeup", { id: b.id }, { ...ctx, sourceSessionId: "s2" }, NOW), /Error: This session has no pending wake-up .*$/, "another session cannot cancel it");
  await assert.rejects(() => executeWakeupTool("cancel_wakeup", { id: "" }, ctx, NOW), /Agent tool argument "id" is required and must be a non-empty string\./);
  assert.ok(claimWakeup(a.id, NOW));
  await assert.rejects(() => executeWakeupTool("cancel_wakeup", { id: a.id }, ctx, NOW + CLAIM_MS - 1), /Error: Wake-up .* is being sent right now and cannot be cancelled\.$/);
  assert.equal((await executeWakeupTool("cancel_wakeup", { id: a.id }, ctx, NOW + CLAIM_MS + 1)).cancelled, true, "once the claim is old");
});

test("both tools need the Agent tools setting, and an unknown name is refused", async (t) => {
  const ctx = setup(t, { toolsEnabled: false });
  await assert.rejects(() => executeWakeupTool("wake_me", { in: "1h", note: "n" }, ctx, NOW), /Error: Agent tools are disabled\. Enable "Agent tools" in omp-web Settings \(System\) first\.$/);
  await assert.rejects(() => executeWakeupTool("cancel_wakeup", {}, ctx, NOW), /Agent tools are disabled/);
  assert.deepEqual(listPendingWakeups("s1"), []);
  await assert.rejects(() => executeWakeupTool("wake_everyone", { in: "1h", note: "n" }, setup(t), NOW), /Error: Unknown agent tool: wake_everyone\.$/);
});

test("the tools never create the store on their own: a list without a store is empty", async (t) => {
  const ctx = setup(t);
  assert.deepEqual(await executeWakeupTool("cancel_wakeup", {}, ctx, NOW), { cancelled: false, pending: [] });
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(join(dir, "omp-web", "wakeups.sqlite")), false);
});

test("a wake-up added through the store by hand is listed and cancelled like the tool's own", async (t) => {
  const ctx = setup(t);
  const { wakeup } = addWakeup({ sessionId: "s1", requestId: "hand", dueAt: NOW + 90 * MINUTE, note: "By hand.", advisor: null, now: NOW });
  const listed = await executeWakeupTool("cancel_wakeup", {}, ctx, NOW);
  assert.deepEqual(listed.pending, [{ id: wakeup.id, wakesAt: tools.formatLocalIso(NOW + 90 * MINUTE), note: "By hand." }]);
  assert.equal((await executeWakeupTool("cancel_wakeup", { id: wakeup.id }, ctx, NOW)).cancelled, true);
});
