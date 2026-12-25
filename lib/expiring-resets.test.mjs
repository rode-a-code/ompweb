import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, beforeEach } from "node:test";

const { ExpiringResets, expiringResetsTimer } = await import("./expiring-resets.ts");
const { ResetClaimError, claimRecorded } = await import("./provider-resets.ts");
const { savedResets } = await import("./provider-saved-resets.ts");
const { zaiSavedResets } = await import("./zai-resets.ts");

const MINUTE = 60_000;
/** What an automatic attempt demands: two to ten minutes left, as the live listing has it right before the spend. */
const GUARD = { minLeftMs: 2 * MINUTE, maxLeftMs: 10 * MINUTE };
const clock = { now: Date.parse("2026-12-25T10:00:00Z") };
const inMinutes = (minutes) => clock.now + minutes * MINUTE;
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

let dir, previousAgentDir;
// The records that keep two servers from spending one use twice live in the agent dir.
before(() => {
  dir = mkdtempSync(join(tmpdir(), "ompweb-expiring-resets-"));
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
});
after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(dir, { recursive: true, force: true });
});
// Each test starts without a record: most spend the same credit, and a record would keep the next one from spending.
beforeEach(() => rmSync(join(dir, "omp-web", "reset-claims"), { recursive: true, force: true }));

const quiet = { notify: () => assert.fail("told"), log: () => {} };

/** One ompweb server: its own listing (through the fake usage reader), claims, notifications and log. Its claims go
 * through the records, as the real ones do. */
function server(reports) {
  const calls = [];
  const notices = [];
  const logs = [];
  const state = { reports, enabled: true, reads: 0, readFails: 0, outcome: { spent: "Reset applied" }, uses: undefined, hold: undefined, onClaim: undefined };
  const resets = new ExpiringResets({
    now: () => clock.now,
    enabled: () => state.enabled,
    usage: async () => {
      state.reads++;
      if (state.readFails > 0) {
        state.readFails--;
        throw new Error("omp is missing");
      }
      return { generatedAt: clock.now, reports: state.reports };
    },
    claim: (request, guard) => claimRecorded(request, {
      list: async () => ({ remaining: state.uses }),
      spend: async () => {
        calls.push([request, guard]);
        if (state.hold) await state.hold;
        if (state.onClaim) await state.onClaim();
        if (state.outcome instanceof Error) throw state.outcome;
        return state.outcome.spent;
      },
    }, "skip"),
    notify: (event) => notices.push(event),
    log: (message) => logs.push(message),
  });
  return { resets, calls, notices, logs, state };
}
const requests = ({ calls }) => calls.map(([request]) => request);
const reasons = ({ notices }) => notices.map((event) => event.reset.reason);

const reset = (overrides = {}) => ({
  available: 1, claimable: 1, credentialId: 5, creditId: "full", title: "One full reset", clears: ["5h", "7d"],
  nextExpiresAt: inMinutes(9), ...overrides,
});
const account = (resets, overrides = {}) => ({ provider: "anthropic", accountLabel: "ada@example.com", resets, ...overrides });
const full = { provider: "anthropic", credentialId: 5, creditId: "full" };

test("off: no usage is read, nothing is spent, nothing is told; the setting is looked at again at the next look", async () => {
  const { resets, calls, notices, state } = server([account([reset()])]);
  state.enabled = false;
  await resets.tick();
  assert.deepEqual([state.reads, calls.length, notices.length], [0, 0, 0]);
  clock.now += 10 * MINUTE;
  state.enabled = true;
  state.reports = [account([reset()])];
  await resets.tick();
  assert.deepEqual(requests({ calls }), [full]);
});

test("a reset with 11 minutes left is left alone until ten minutes remain, then it is used", async () => {
  const { resets, calls, state } = server([account([reset({ nextExpiresAt: inMinutes(11) })])]);
  await resets.tick();
  assert.deepEqual(requests({ calls }), []);
  clock.now += MINUTE;
  await resets.tick();
  assert.deepEqual(requests({ calls }), [full]);
  // The listing was read once: a look spends from what the last read saw.
  assert.equal(state.reads, 1);
});

test("a reset with 9 minutes left is used at once and told about, naming the account and what it cleared", async () => {
  const { resets, calls, notices, logs } = server([account([reset()])]);
  await resets.tick();
  assert.deepEqual(requests({ calls }), [full]);
  assert.deepEqual(calls[0][1], GUARD);
  assert.deepEqual(notices, [{
    type: "resetUsed", sessionId: "", sessionName: null,
    reset: { provider: "anthropic", accountLabel: "ada@example.com", clears: ["5h", "7d"] },
  }]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /ada@example\.com/);
});

test("an account without an email is told as the usage panel labels it", async () => {
  const { resets, notices } = server([account([reset()], { accountLabel: undefined, accountIndex: 2 })]);
  await resets.tick();
  assert.deepEqual(notices[0].reset, { provider: "anthropic", accountIndex: 2, clears: ["5h", "7d"] });
});

test("nothing is spent without a name for the reset spent next, without an expiry date, or for a provider omp cannot spend for", async () => {
  const { resets, calls } = server([
    account([reset({ creditId: undefined }), reset({ creditId: "b", nextExpiresAt: undefined })]),
    account([reset({ creditId: "c" })], { provider: "openai" }),
  ]);
  await resets.tick();
  assert.deepEqual(requests({ calls }), []);
});

test("a reset that cannot be claimed yet is tried every minute, and spent once the live listing allows it", async () => {
  // Needs a reached limit at first: the live listing refuses, spending nothing.
  const { resets, calls, notices, state } = server([account([reset({ claimable: 0, nextExpiresAt: inMinutes(4) })])]);
  state.outcome = new ResetClaimError("cooling down", "reset_unavailable", 409);
  await resets.tick();
  assert.deepEqual(requests({ calls }), [full]);
  // A limit was reached meanwhile: the next attempt goes through.
  clock.now += MINUTE;
  state.outcome = { spent: "Reset applied" };
  await resets.tick();
  assert.deepEqual([requests({ calls }), notices.length], [[full, full], 1]);
});

test("a reset that stays unclaimable until it expires is tried each minute and told once, with the reason", async () => {
  const { resets, calls, notices, state } = server([account([reset({ claimable: 0, nextExpiresAt: inMinutes(4) })])]);
  state.outcome = new ResetClaimError("cooling down", "reset_unavailable", 409);
  for (let minute = 0; minute < 4; minute++) {
    await resets.tick();
    clock.now += MINUTE;
  }
  await resets.tick();
  // Four, three and two minutes left: three attempts, then the loss is told once.
  assert.deepEqual([calls.length, notices.length, reasons({ notices })], [3, 1, ["cooling down"]]);
});

test("the listing is read again every five minutes, so one read that missed a reset does not cost its window", async () => {
  const expiresAt = inMinutes(8);
  const { resets, calls, state } = server([]);
  await resets.tick();
  assert.equal(state.reads, 1);
  // The reset shows up four minutes later: not read yet, then read and spent a minute later.
  clock.now += 4 * MINUTE;
  state.reports = [account([reset({ nextExpiresAt: expiresAt })])];
  await resets.tick();
  assert.deepEqual([state.reads, calls.length], [1, 0]);
  clock.now += MINUTE;
  await resets.tick();
  assert.deepEqual([state.reads, requests({ calls })], [2, [full]]);
});

test("the expiry that counts is the next credit's own, not the account's soonest", async () => {
  const raw = {
    availableCount: 2, redeemableCount: 2, nextCreditId: "later",
    credits: [
      { id: "soon", title: "Soon", remainingCount: 1, expiresAt: new Date(inMinutes(5)).toISOString() },
      { id: "later", title: "Later", remainingCount: 1, expiresAt: new Date(inMinutes(60 * 24)).toISOString() },
    ],
  };
  const resets = savedResets("anthropic", raw, 5, clock.now);
  assert.equal(resets.expiresAt, inMinutes(5));
  assert.equal(resets.nextExpiresAt, inMinutes(60 * 24));
  const later = server([account([resets])]);
  await later.resets.tick();
  assert.deepEqual(requests(later), []);
  const soon = server([account([savedResets("anthropic", { ...raw, nextCreditId: "soon" }, 5, clock.now)])]);
  await soon.resets.tick();
  assert.deepEqual(requests(soon), [{ ...full, creditId: "soon" }]);
});

test("Codex names no credit: the reset is named by the expiry of the one omp spends first", async () => {
  // What omp reports for Codex: the soonest expiry and the credits' dates, no ids.
  const codex = {
    provider: "openai-codex", accountLabel: "codex@example.com",
    resets: [{ available: 2, claimable: 2, credentialId: 2, clears: [], expiresAt: inMinutes(8) }],
  };
  const { resets, calls, notices } = server([codex]);
  await resets.tick();
  assert.deepEqual(requests({ calls }), [{ provider: "openai-codex", credentialId: 2, creditId: `soonest:${inMinutes(8)}` }]);
  assert.deepEqual(notices[0].reset, { provider: "openai-codex", accountLabel: "codex@example.com", clears: [] });
});

test("two servers racing for one credit spend it once and tell once", async () => {
  const a = server([account([reset()])]);
  const b = server([account([reset()])]);
  const { promise, resolve } = Promise.withResolvers();
  a.state.hold = promise;
  const first = a.resets.tick();
  await settle();
  const second = b.resets.tick();
  await settle();
  resolve();
  await Promise.all([first, second]);
  assert.equal(a.calls.length + b.calls.length, 1);
  assert.equal(a.notices.length + b.notices.length, 1);
  // The window is still open: looked at again a minute later, and then the credit is left alone.
  clock.now += MINUTE;
  await a.resets.tick();
  await b.resets.tick();
  assert.equal(a.calls.length + b.calls.length, 1);
  assert.equal(a.notices.length + b.notices.length, 1);
});

test("a restart after an attempt leaves the credit alone, without a word", async () => {
  const before = server([account([reset()])]);
  await before.resets.tick();
  clock.now += MINUTE;
  const after = server([account([reset()])]);
  await after.resets.tick();
  assert.deepEqual([before.calls.length, after.calls.length, after.notices.length], [1, 0, 0]);
});

test("a reset whose earlier attempt never reported, its ompweb having stopped, is not tried again and is told at its expiry", async () => {
  // A record of an attempt under way whose server stopped before it ended, older than any attempt runs.
  const folder = join(dir, "omp-web", "reset-claims");
  mkdirSync(folder, { recursive: true });
  const name = `${createHash("sha256").update("anthropic/5/full/1").digest("hex").slice(0, 40)}.json`;
  writeFileSync(join(folder, name), JSON.stringify({ provider: "anthropic", credentialId: 5, creditId: "full", remaining: 1, at: Date.now() - 10 * MINUTE, pid: 1 }));
  const crashed = server([account([reset({ nextExpiresAt: inMinutes(3) })])]);
  await crashed.resets.tick();
  assert.deepEqual([requests(crashed), crashed.notices], [[], []]);
  clock.now += 3 * MINUTE;
  await crashed.resets.tick();
  assert.deepEqual(reasons(crashed), ["An earlier attempt on it never reported its result, so it was not tried again."]);
});

test("a refusal is tried again a minute later, until the reset is used", async () => {
  const { resets, calls, notices, state } = server([account([reset()])]);
  state.outcome = new ResetClaimError("nothing to reset right now", "reset_refused", 409);
  await resets.tick();
  assert.deepEqual([calls.length, notices.length], [1, 0]);
  clock.now += MINUTE;
  state.outcome = { spent: "Reset applied" };
  await resets.tick();
  assert.deepEqual([calls.length, notices.length, [notices[0].reset.reason]], [2, 1, [undefined]]);
});

test("a reset whose outcome nobody heard is told once and never spent again", async () => {
  const first = server([account([reset()])]);
  first.state.outcome = new ResetClaimError("omp stopped before it reported the result.", "reset_unconfirmed", 502);
  await first.resets.tick();
  assert.deepEqual(reasons(first), ["omp stopped before it reported the result."]);
  assert.equal(first.logs.length, 1);
  clock.now += MINUTE;
  const second = server([account([reset()])]);
  await second.resets.tick();
  await first.resets.tick();
  assert.deepEqual([first.calls.length, second.calls.length, first.notices.length + second.notices.length], [1, 0, 1]);
});

test("a reset that stays refused until it expires is told once, by one of two servers", async () => {
  const a = server([account([reset({ nextExpiresAt: inMinutes(3) })])]);
  const b = server([account([reset({ nextExpiresAt: inMinutes(3) })])]);
  for (const { state } of [a, b]) state.outcome = new ResetClaimError("cooling down", "reset_unavailable", 409);
  for (let minute = 0; minute < 3; minute++) {
    await a.resets.tick();
    await b.resets.tick();
    assert.equal(a.notices.length + b.notices.length, 0);
    clock.now += MINUTE;
  }
  await a.resets.tick();
  await b.resets.tick();
  await a.resets.tick();
  // Two minutes before it expires nothing is started any more, so each server tried twice.
  assert.deepEqual([a.calls.length + b.calls.length, reasons({ notices: [...a.notices, ...b.notices] })], [4, ["cooling down"]]);
  assert.equal([...a.logs, ...b.logs].length, 1);
});

test("a reset no longer offered, used by hand meanwhile, is not reported: the listing is read again and drops it", async () => {
  const { resets, calls, notices, state } = server([account([reset({ nextExpiresAt: inMinutes(4) })])]);
  state.outcome = new ResetClaimError("The provider no longer offers this reset, so nothing was spent.", "reset_gone", 409);
  await resets.tick();
  assert.equal(state.reads, 1);
  clock.now += MINUTE;
  state.reports = [account([])];
  await resets.tick();
  assert.deepEqual([state.reads, calls.length], [2, 1]);
  clock.now += 3 * MINUTE;
  await resets.tick();
  assert.deepEqual([calls.length, notices.length], [1, 0]);
});

test("a reset refused earlier and spent after all in its last minutes, by hand or from the other ompweb, is not reported", async () => {
  const expiresAt = inMinutes(4);
  const { resets, calls, notices, state } = server([account([reset({ nextExpiresAt: expiresAt })])]);
  state.outcome = new ResetClaimError("cooling down", "reset_unavailable", 409);
  await resets.tick();
  // Spent elsewhere while this server waits for its next look; its listing has not caught up.
  await claimRecorded(full, { list: async () => ({ expiresAt }), spend: async () => "Reset applied" }, "proceed");
  clock.now = expiresAt + 1;
  await resets.tick();
  assert.deepEqual([calls.length, notices.length], [1, 0]);
});

test("nothing is started with less than two minutes left: that reset is told as lost at its expiry, with the reason", async () => {
  const late = server([account([reset({ nextExpiresAt: inMinutes(1.5) })])]);
  await late.resets.tick();
  clock.now += MINUTE;
  await late.resets.tick();
  assert.deepEqual(requests(late), []);
  assert.deepEqual(late.notices, []);
  clock.now += MINUTE;
  await late.resets.tick();
  assert.deepEqual(reasons(late), ["It had less than 2 minutes left when it was seen."]);
  // Two minutes is enough.
  const edge = server([account([reset({ nextExpiresAt: inMinutes(2) })])]);
  await edge.resets.tick();
  assert.deepEqual(requests(edge), [full]);
});

test("the setting is read again right before each spend, so switching it off anywhere stops both servers", async () => {
  const { resets, calls, state } = server([account([reset()]), account([reset({ credentialId: 6 })], { accountLabel: "bob@example.com" })]);
  // Turned off on the other server while the first claim is under way.
  state.onClaim = () => { state.enabled = false; };
  await resets.tick();
  assert.deepEqual(requests({ calls }), [full]);
  clock.now += 10 * MINUTE;
  await resets.tick();
  assert.deepEqual([state.reads, calls.length], [1, 1]);
});

test("GLM resets are spent per kind, each with its own expiry", async () => {
  const resets = zaiSavedResets([
    { id: "FIVE_HOUR:15", type: "FIVE_HOUR", recordId: 15, expiresAt: inMinutes(4) },
    { id: "WEEK:21", type: "WEEK", recordId: 21, expiresAt: inMinutes(60 * 24 * 9) },
  ], 1);
  const glm = server([{ provider: "zai", accountLabel: "me@example.com", resets }]);
  await glm.resets.tick();
  assert.deepEqual(requests(glm), [{ provider: "zai", credentialId: 1, creditId: "FIVE_HOUR:15" }]);
  assert.deepEqual(glm.notices[0].reset, { provider: "zai", accountLabel: "me@example.com", clears: ["5h"] });
});

test("sleeping past a reset's expiry spends nothing", async () => {
  const { resets, calls } = server([account([reset()])]);
  clock.now += 20 * MINUTE;
  await resets.tick();
  assert.deepEqual(requests({ calls }), []);
});

test("usage that cannot be read is logged and read again a minute later, so a reset is not lost to one failure", async () => {
  const { resets, calls, logs, state } = server([account([reset({ nextExpiresAt: inMinutes(4) })])]);
  state.readFails = 1;
  await resets.tick();
  assert.deepEqual([calls.length, logs.length], [0, 1]);
  assert.match(logs[0], /omp is missing/);
  clock.now += MINUTE;
  await resets.tick();
  assert.deepEqual([state.reads, requests({ calls })], [2, [full]]);
});

/** A timer over fakes, on a clock that runs with the test's, looking at one reset that expires in `minutes`. */
function timed(enabledNow, minutes, firstLookMs) {
  const started = Date.now();
  const state = { looks: 0, reads: 0, calls: 0, enabled: enabledNow };
  const timer = expiringResetsTimer({
    now: () => clock.now + (Date.now() - started),
    enabled: () => { state.looks++; return state.enabled; },
    usage: async () => {
      state.reads++;
      return { generatedAt: 0, reports: [account([reset({ nextExpiresAt: clock.now + minutes * MINUTE })])] };
    },
    claim: async () => { state.calls++; return { spent: "Reset applied" }; },
    ...quiet,
  }, { firstLookMs, lookEveryMs: 5 });
  return { timer, state };
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the timer looks again and again on its own, reading usage only when that is due", async () => {
  const { timer, state } = timed(true, 30, 5);
  timer.start();
  await pause(150);
  timer.stop();
  assert.deepEqual([state.looks > 3, state.reads, state.calls], [true, 1, 0]);
});

test("turning the setting on looks at once, and arms the timer that a start left waiting", async () => {
  const { timer, state } = timed(false, 9, 60_000);
  timer.start();
  state.enabled = true;
  await timer.check();
  assert.deepEqual([state.reads, state.calls], [1, 1]);
  // Running from here on: it looks again by itself.
  const looks = state.looks;
  await pause(40);
  timer.stop();
  assert.equal(state.looks > looks, true);
});
