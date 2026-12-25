import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { act, cleanup, renderHook } = await import("@testing-library/react/pure.js");

const { formatUsageReset, useProviderUsage, usageBucketLabel, usageResetDate } = await import("./AppShell-provider-usage.ts");

test("usageBucketLabel distinguishes Anthropic tiers and Antigravity buckets (#284)", () => {
  assert.equal(usageBucketLabel({ provider: "anthropic", tier: "fable" }), "Fable");
  assert.equal(usageBucketLabel({ provider: "anthropic" }), undefined);
  assert.equal(usageBucketLabel({ provider: "google-antigravity", bucket: "Gemini" }), "Gemini");
  assert.equal(usageBucketLabel({ provider: "google-antigravity", bucket: "Claude & GPT (shared)" }), "Claude & GPT (shared)");
  assert.equal(usageBucketLabel({ provider: "google-antigravity", bucket: "Gemini", tier: "pro" }), "Gemini");
  // Other providers' tiers are quota tiers, not bucket names.
  assert.equal(usageBucketLabel({ provider: "openai-codex", tier: "pro" }), undefined);
});

test("time left turns to days from 24 hours on, with the date beside it", () => {
  assert.deepEqual([45, 224, 1439, 1440, 14_173].map((minutes) => formatUsageReset(minutes, "minutes")), ["45m", "3h 44m", "23h 59m", "1d", "9d 20h"]);
  const now = new Date(2026, 11, 25, 12).getTime();
  assert.equal(usageResetDate(new Date(2027, 0, 3, 16).getTime(), "en", now), "Jan 3");
  assert.equal(usageResetDate(now + 23 * 3_600_000, "en", now), null);
  assert.equal(usageResetDate(undefined, "en", now), null);
});

const snapshot = (percent) => ({ reports: [{ provider: "provider", fiveHour: { percent } }] });

test("manual refresh gets fresh limits on older browsers while automatic polling stays silent", async () => {
  const originalFetch = globalThis.fetch;
  const originalInterval = window.setInterval;
  const originalClear = window.clearInterval;
  const sizeDescriptor = Object.getOwnPropertyDescriptor(URLSearchParams.prototype, "size");
  let poll;
  let finishPoll;
  let freshPercent = 10;
  let cachedPercent = 10;
  try {
    delete URLSearchParams.prototype.size;
    window.setInterval = (callback) => { poll = callback; return 1; };
    window.clearInterval = () => {};
    globalThis.fetch = async (url) => {
      if (new URL(url, "http://localhost").searchParams.get("refresh") === "true") cachedPercent = freshPercent;
      if (finishPoll) await new Promise((resolve) => { finishPoll.resolve = resolve; });
      return { ok: true, json: async () => snapshot(cachedPercent) };
    };
    const { result, unmount } = renderHook(() => useProviderUsage("", 300_000));
    await act(async () => {});
    assert.equal(result.current.snapshot.reports[0].fiveHour.percent, 10);
    freshPercent = 80;
    finishPoll = {};
    act(() => poll());
    assert.equal(result.current.loading, false, "background polling must not change the loading state");
    assert.equal(result.current.snapshot.reports[0].fiveHour.percent, 10);
    await act(async () => { finishPoll.resolve(); });
    finishPoll = undefined;
    assert.equal(result.current.snapshot.reports[0].fiveHour.percent, 10, "automatic polling must not force cache invalidation");
    let refreshed;
    await act(async () => { refreshed = await result.current.refresh(); });
    assert.equal(refreshed, true);
    assert.equal(result.current.snapshot.reports[0].fiveHour.percent, 80, "manual refresh must request fresh limits even without URLSearchParams.size");
    freshPercent = 95;
    finishPoll = {};
    act(() => poll());
    let queuedRefresh;
    act(() => { queuedRefresh = result.current.refresh(); });
    await act(async () => {
      const resolve = finishPoll.resolve;
      finishPoll = undefined;
      resolve();
      assert.equal(await queuedRefresh, true);
    });
    assert.equal(result.current.snapshot.reports[0].fiveHour.percent, 95, "manual refresh during a background poll must still fetch fresh limits");
    finishPoll = {};
    let cancelled;
    act(() => { cancelled = result.current.refresh(); });
    unmount();
    await act(async () => { finishPoll.resolve(); });
    assert.equal(await cancelled, false, "an unmounted refresh cannot report success");
  } finally {
    cleanup();
    globalThis.fetch = originalFetch;
    window.setInterval = originalInterval;
    window.clearInterval = originalClear;
    if (sizeDescriptor) Object.defineProperty(URLSearchParams.prototype, "size", sizeDescriptor);
  }
});
