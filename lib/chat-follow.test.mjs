import assert from "node:assert/strict";
import test from "node:test";

const { followAfterScroll } = await import("./chat-follow.ts");

const at = (scrollTop, scrollHeight = 2000, clientHeight = 500) => ({ scrollTop, scrollHeight, clientHeight });

test("the reader scrolling up stops following at once; returning near the end resumes it", () => {
  let state = followAfterScroll({ following: true, top: 1500 }, at(1490), true);
  assert.equal(state.following, false);
  state = followAfterScroll(state, at(1200), true);
  assert.equal(state.following, false);
  state = followAfterScroll(state, at(1400), true);
  assert.equal(state.following, false, "coming down, but still far from the end");
  state = followAfterScroll(state, at(1480), true);
  assert.equal(state.following, true);
});

test("a position the browser moved itself changes nothing", () => {
  // Content shrank while the reader was away from the end.
  assert.equal(followAfterScroll({ following: true, top: 900 }, at(800), false).following, true);
  assert.equal(followAfterScroll({ following: false, top: 100 }, at(1500), false).following, false);
  // The end moved up under a following reader: they are still at it.
  assert.equal(followAfterScroll({ following: true, top: 1500 }, at(1000, 1500), true).following, true);
});
