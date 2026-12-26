import assert from "node:assert/strict";
import test, { afterEach } from "node:test";

const { getProcessDetails, setProcessDetails, toggledProcessDetails, turnStartsOpen } = await import("./process-details-pref.ts");

const KEY = "omp-web:process-details";
const OLD_KEY = "omp-web:keep-agent-comments";

/** A browser's storage as a map; `blocked` is one that throws on every read and write. */
function fakeWindow(entries, { blocked = false } = {}) {
  const store = new Map(entries);
  globalThis.window = {
    localStorage: {
      getItem: (key) => {
        if (blocked) throw new Error("SecurityError");
        return store.get(key) ?? null;
      },
      setItem: (key, value) => {
        if (blocked) throw new Error("QuotaExceededError");
        store.set(key, String(value));
      },
      removeItem: (key) => store.delete(key),
    },
    read: () => Object.fromEntries(store),
  };
  return globalThis.window;
}

afterEach(() => {
  delete globalThis.window;
});

test("the preference is auto until a stored choice says otherwise, and junk is no choice", () => {
  fakeWindow([]);
  assert.equal(getProcessDetails(), "auto");
  fakeWindow([[KEY, "minimized"]]);
  assert.equal(getProcessDetails(), "minimized");
  fakeWindow([[KEY, "shown"]]);
  assert.equal(getProcessDetails(), "shown");
  fakeWindow([[KEY, "sometimes"], [OLD_KEY, "true"]]);
  assert.equal(getProcessDetails(), "auto", "a value that is not one of the three is not absent, so the old switch does not speak");
});

test("the old keep-agent-comments switch migrates: its true meant shown, and only while nothing newer is stored", () => {
  fakeWindow([[OLD_KEY, "true"]]);
  assert.equal(getProcessDetails(), "shown");
  fakeWindow([[OLD_KEY, "false"]]);
  assert.equal(getProcessDetails(), "auto");
  // A choice made since outranks it, in both directions.
  fakeWindow([[OLD_KEY, "true"], [KEY, "auto"]]);
  assert.equal(getProcessDetails(), "auto");
  fakeWindow([[OLD_KEY, "false"], [KEY, "minimized"]]);
  assert.equal(getProcessDetails(), "minimized");
});

test("storing a choice writes the new key and retires the old one", () => {
  const window = fakeWindow([[OLD_KEY, "true"]]);
  assert.equal(getProcessDetails(), "shown");
  setProcessDetails("minimized");
  assert.deepEqual(window.read(), { [KEY]: "minimized" });
  assert.equal(getProcessDetails(), "minimized");
  setProcessDetails("auto");
  assert.deepEqual(window.read(), { [KEY]: "auto" });
});

test("a browser that refuses storage keeps the default and takes a change without throwing", () => {
  fakeWindow([], { blocked: true });
  assert.equal(getProcessDetails(), "auto");
  setProcessDetails("shown");
  assert.equal(getProcessDetails(), "auto");
});

test("a turn's process starts open by preference: the running one unless minimized, a finished one when shown, or kept open under auto", () => {
  const table = {
    auto: { running: [true, true], finished: [false, true] },
    minimized: { running: [false, false], finished: [false, false] },
    shown: { running: [true, true], finished: [true, true] },
  };
  for (const [preference, expected] of Object.entries(table)) {
    for (const live of [true, false]) {
      for (const keptOpen of [false, true]) {
        const want = (live ? expected.running : expected.finished)[keptOpen ? 1 : 0];
        assert.equal(turnStartsOpen(preference, live, keptOpen), want, `${preference}, ${live ? "running" : "finished"}, kept ${keptOpen}`);
      }
    }
  }
});

test("the top bar's button goes to minimized, and back to shown from there", () => {
  assert.equal(toggledProcessDetails("auto"), "minimized");
  assert.equal(toggledProcessDetails("minimized"), "shown");
  assert.equal(toggledProcessDetails("shown"), "minimized");
});
