import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { savePools } from "./pools.ts";
import { sessionIndexGeneration } from "./session-index-generation.ts";
import * as lock from "../session-lock.ts";
import { loadNotificationLevels, setWorkspaceNotificationLevel } from "../notification-level-registry.ts";

function poolWith(clonePaths) {
  return [{
    id: "p1",
    label: "Pool",
    enabled: true,
    members: [{ hostId: "local", projectsRoot: "/clones", provisioned: true, draining: false }],
    projects: [{
      id: "proj1",
      name: "Proj",
      origin: "https://example.com/proj.git",
      clonePaths,
      addedAt: "2026-01-01T00:00:00.000Z",
      hidden: false,
    }],
  }];
}

test("unbinding pool clones carries the pool key's protection and notification level to their folder keys", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-pool-marks-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    lock.setupPin("alice", "1234");
    lock.setWorkspaceProtected(["pool:p1:proj1"], true);
    setWorkspaceNotificationLevel(["pool:p1:proj1"], "off");
    const generation0 = sessionIndexGeneration();

    savePools(poolWith({ local: "/clones/proj", remote: "/remote/proj" }));
    assert.ok(sessionIndexGeneration() > generation0, "saving pools bumps the session-index generation");
    assert.equal(lock.lockMarks().workspaces.has("pool:p1:proj1"), true);
    assert.equal(lock.lockMarks().workspaces.has("/clones/proj"), false, "a still-bound clone keeps the pool key only");
    assert.equal(lock.lockMarks().workspaces.has("remote:/remote/proj"), false);
    assert.equal(loadNotificationLevels().workspaces["pool:p1:proj1"], "off");

    // One host unbinds: its clone folder inherits the mark and level while the pool project (and pool key) remains.
    savePools(poolWith({ local: "/clones/proj" }));
    assert.equal(lock.lockMarks().workspaces.has("pool:p1:proj1"), true, "the pool key stays while the project exists");
    assert.equal(lock.lockMarks().workspaces.has("remote:/remote/proj"), true);
    assert.equal(lock.lockMarks().workspaces.has("/clones/proj"), false, "the still-bound clone did not need a folder key");
    assert.equal(loadNotificationLevels().workspaces["remote:/remote/proj"], "off");
    assert.equal(loadNotificationLevels().workspaces["pool:p1:proj1"], "off");

    // Removing the whole pool project unbinds the last clone and drops the pool key after carrying it.
    savePools([]);
    assert.equal(lock.lockMarks().workspaces.has("pool:p1:proj1"), false);
    assert.equal(lock.lockMarks().workspaces.has("/clones/proj"), true);
    assert.equal(lock.lockMarks().workspaces.has("remote:/remote/proj"), true);
    assert.equal(loadNotificationLevels().workspaces["pool:p1:proj1"], undefined);
    assert.equal(loadNotificationLevels().workspaces["/clones/proj"], "off");
    assert.equal(loadNotificationLevels().workspaces["remote:/remote/proj"], "off");
  } finally {
    try {
      lock.lockOwner("alice");
    } catch {
      // ignore cleanup
    }
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
