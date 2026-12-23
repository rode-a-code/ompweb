import assert from "node:assert/strict";
import { test } from "node:test";

const { updateOmpOnHosts } = await import("./omp-auto-update.ts");

const hosts = {
  newer: { canUpdate: true, availableVersion: "2.0.0" },
  current: { canUpdate: false, availableVersion: "1.0.0" },
  offline: null,
  blocked: { canUpdate: false, availableVersion: "2.0.0" },
};

function deps(enabled) {
  const updated = [];
  return {
    updated,
    enabled: () => enabled,
    hostIds: () => ["offline", "newer", "current", "blocked"],
    check: async (id) => {
      if (!hosts[id]) throw new Error("host is offline");
      return { omp: hosts[id] };
    },
    update: async (id, target, version) => { updated.push([id, target, version]); },
  };
}

test("auto update installs omp only on hosts that can take a newer one, and a failing host stops no other", async (t) => {
  t.mock.method(console, "warn", () => {});
  const on = deps(true);
  await updateOmpOnHosts(on);
  assert.deepEqual(on.updated, [["newer", "omp", "2.0.0"]]);

  const off = deps(false);
  await updateOmpOnHosts(off);
  assert.deepEqual(off.updated, []);
});
