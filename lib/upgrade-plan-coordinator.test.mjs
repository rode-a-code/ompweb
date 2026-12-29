import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { mock } from "bun:test";

const realHub = await import("./hosts/hub.ts");
const realWorker = await import("./hosts/update-worker.ts");
const realNpm = await import("./npm-update.ts");
mock.module("./hosts/update-worker.ts", () => ({
  ...realWorker,
  fetchHostUpdateBytes: async (url) => {
    if (url === `https://raw.githubusercontent.com/rode-a-code/ompweb/rode-v${target}/lib/hosts/link-protocol.ts`) return Buffer.from("export const MIN_LINK_PROTOCOL_VERSION = 13;\nexport const LINK_PROTOCOL_VERSION = 13;\n");
    // The fork release the candidate's notes name: every platform's runner asset (#608).
    if (url.includes("oh-my-pi")) return Buffer.from(JSON.stringify({ tag_name: runnerTag, assets: runnerAssets.map((name) => ({ name, digest: `sha256:${runnerDigest}` })) }));
    if (url !== `https://api.github.com/repos/rode-a-code/ompweb/releases/tags/rode-v${target}`) throw new Error(`unexpected update URL: ${url}`);
    return Buffer.from(JSON.stringify({ tag_name: `rode-v${target}`, body: `notes\n\nomp: ompweb-dev/oh-my-pi ${runnerTag}\n`, assets: releaseAssets() }));
  },
}));
mock.module("./npm-update.ts", () => ({ ...realNpm, checkNpmUpdate: async () => ({ availableVersion: "0.8.0", updateAvailable: true }) }));
let participants = [], readStatus, accept;
let now;
mock.module("./hosts/hub.ts", () => ({
  ...realHub,
  hostsSnapshot: () => ({ hosts: participants.map(({ host }) => host) }),
  getHostUpgradeInventory: async () => participants,
  getHostSoftwareUpdates: (...args) => { now += 1; return readStatus(...args); },
  updateHostSoftware: (...args) => accept(...args),
}));
const { buildUpgradePlan, getUpgradePlan, upgradePlanPath, upgradePlannedHosts, upgradePlanTimings, removeUpgradePlan, prepareUpgradePlan, approveUpgradePlan, getApprovedReleasePin } = await import("./upgrade-plan.ts");
const state = await import("./self-update-state.ts");
const id = "12345678-1234-4234-8234-123456789012";
const target = "0.8.0";
const runnerTag = "v19.0.0-int.202611191402.g28d1a42";
const runnerAssets = ["ompweb-omp-linux-x64", "ompweb-omp-linux-arm64", "ompweb-omp-darwin-x64", "ompweb-omp-darwin-arm64", "ompweb-omp-windows-x64.exe"];
const approvedPin = { version: target, releaseRepo: "rode-a-code/ompweb",
  // Canonical order, as validateApprovedReleasePin returns it: the approval fingerprint hashes this JSON.
  assets: { "ompweb-linux-x64.tar.gz": "a".repeat(64), ...Object.fromEntries([...runnerAssets].sort().map((name) => [name, "c".repeat(64)])) },
  npm: { tarball: `https://github.com/rode-a-code/ompweb/releases/download/rode-v${target}/ompweb.tgz`, integrity: `sha256-${Buffer.from("a".repeat(64), "hex").toString("base64")}` },
  runner: { repo: "ompweb-dev/oh-my-pi", tag: runnerTag } };
let metadataDigest = "a".repeat(64);
let metadataPackageDigest = "a".repeat(64);
/** "valid" | "missing" | "duplicate" | "invalid": the release's ompweb.tgz assets. */
let packageAssetMode = "valid";
let runnerDigest = "c".repeat(64);
function releaseAssets() {
  const platform = { name: "ompweb-linux-x64.tar.gz", digest: `sha256:${metadataDigest}` };
  if (packageAssetMode === "missing") return [platform];
  if (packageAssetMode === "duplicate") return [platform, { name: "ompweb.tgz", digest: `sha256:${metadataPackageDigest}` }, { name: "ompweb.tgz", digest: `sha256:${metadataPackageDigest}` }];
  if (packageAssetMode === "invalid") return [platform, { name: "ompweb.tgz", digest: `sha256:${"g".repeat(64)}` }];
  return [platform, { name: "ompweb.tgz", digest: `sha256:${metadataPackageDigest}` }];
}
function fixture(t, count = 2, compatibleLast = false) {
  now = Date.now();
  t.mock.method(Date, "now", () => now);
  metadataDigest = "a".repeat(64);
  metadataPackageDigest = "a".repeat(64);
  packageAssetMode = "valid";
  runnerDigest = "c".repeat(64);
  const root = mkdtempSync(join(tmpdir(), "coordinator-test-"));
  const keys = ["PI_CODING_AGENT_DIR", "TMPDIR", "TMP", "TEMP"];
  const before = keys.map((key) => process.env[key]);
  for (const key of keys) process.env[key] = root;
  const timings = { ...upgradePlanTimings };
  upgradePlanTimings.hostTimeoutMs = 30;
  upgradePlanTimings.pollMs = 1;
  participants = Array.from({ length: count }, (_, i) => ({
    host: { id: `worker-${i}`, label: `Worker ${i}`, status: "online", hostVersion: compatibleLast && i === count - 1 ? 13 : 12,
      serverVersion: 12, ompwebVersion: "0.7.1", platform: "linux", apiVersion: 1 },
    maintenance: true, sessionProcesses: 0, activeTurns: 0, sessionIds: [],
  }));
  const plan = buildUpgradePlan({ id, fromVersion: "0.7.1", targetVersion: target,
    compatibility: { min: 13, max: 13 }, inventory: participants, sharedLocal: false, localMissing: false });
  plan.approved = { force: true, at: new Date().toISOString() };
  store(plan);
  const inventory = participants.map(({ host }) => ({
    id: host.id, version: host.ompwebVersion ?? null, protocol: host.hostVersion,
    maintenance: host.apiVersion ?? null,
  })).sort((a, b) => a.id.localeCompare(b.id));
  writeFileSync(join(dirname(upgradePlanPath(id)), "identity.json"), JSON.stringify({ inventory, snapshot: createHash("sha256").update(JSON.stringify(inventory)).digest("hex"), release: createHash("sha256").update(JSON.stringify({ compatibility: plan.compatibility, pin: approvedPin })).digest("hex"), pin: approvedPin }), { mode: 0o600 });
  state.ensureSecureRoot(true);
  state.atomicWrite(state.leasePath(), JSON.stringify({ attemptId: id, expiresAt: Date.now() + 50 }));
  t.after(() => {
    Object.assign(upgradePlanTimings, timings);
    keys.forEach((key, i) => { if (before[i] === undefined) delete process.env[key]; else process.env[key] = before[i]; });
    rmSync(root, { recursive: true, force: true });
  });
  return plan;
}
function store(plan) {
  const path = upgradePlanPath(id);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(plan), { mode: 0o600 });
}
/** Replaces the fixture's stored approval identity with one for `pin`, keeping its recorded inventory. */
function writeIdentity(pin) {
  const path = join(dirname(upgradePlanPath(id)), "identity.json");
  const identity = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...identity, release: createHash("sha256").update(JSON.stringify({ compatibility: { min: 13, max: 13 }, pin })).digest("hex"), pin }), { mode: 0o600 });
}
function receipt(operation, version = target) { return { ompweb: { currentVersion: version }, operation: operation ? { target: "ompweb", ...operation } : null }; }

test("all incompatible hosts prepare before either commits and retain their operation identities", async (t) => {
  fixture(t);
  const accepted = new Map(), order = [];
  accept = async (host, _target, version, options) => {
    order.push(`${host}:${options.phase}`);
    assert.equal(version, target);
    assert.deepEqual(options.releasePin, approvedPin);
    assert.equal(options.requireReleasePin, true);
    assert.ok(state.readStateJson(state.leasePath()).expiresAt > Date.now() + 29 * 60_000);
    const previous = accepted.get(host);
    if (previous) assert.equal(previous.id, options.operationId);
    const operation = { id: options.operationId, version, state: options.phase === "commit" ? "succeeded" : "running", prepared: true };
    accepted.set(host, operation);
    if (options.phase === "commit") Object.assign(participants.find((item) => item.host.id === host).host, { ompwebVersion: target, hostVersion: 13 });
    return { operation };
  };
  readStatus = async (host) => receipt(accepted.get(host), participants.find((item) => item.host.id === host).host.ompwebVersion);
  const result = await upgradePlannedHosts(id);
  assert.deepEqual(order, ["worker-0:prepare", "worker-1:prepare", "worker-0:commit", "worker-1:commit"]);
  assert.equal(result.state, "ready");
  assert.deepEqual(result.hosts.map((host) => host.stage), ["ready", "ready"]);
});

test("an unacknowledged host exhausts the controlled deadline without authorizing cutover", async (t) => {
  fixture(t, 1);
  let polls = 0;
  const phases = [];
  readStatus = async () => { polls++; return receipt(null, "0.7.1"); };
  accept = async (_host, _target, version, options) => {
    phases.push(options.phase);
    return { operation: { id: options.operationId, version, state: "running" } };
  };
  await assert.rejects(upgradePlannedHosts(id), { code: "host_upgrade_timeout" });
  assert.ok(polls >= 30 && polls <= 32, "the unchanged 30 ms deadline expires in bounded logical polls");
  assert.ok(!phases.includes("commit"));
  assert.equal(getUpgradePlan(id).state, "failed");
});

for (const mismatch of ["id", "version"]) test(`a succeeded receipt with another ${mismatch} cannot authorize server cutover`, async (t) => {
  const plan = fixture(t, 1);
  plan.hosts[0].operationId = "87654321-1234-4234-8234-123456789012";
  store(plan);
  readStatus = async () => receipt({ id: mismatch === "id" ? id : plan.hosts[0].operationId,
    version: mismatch === "version" ? "0.9.0" : target, state: "succeeded" });
  accept = async () => { throw new Error("A receipt at the target must not trigger another installation"); };
  await assert.rejects(upgradePlannedHosts(id), { code: "plan_changed" });
  assert.equal(getUpgradePlan(id).state, "failed");
});

test("failure committing the second host retains the first receipt and requires recovery", async (t) => {
  fixture(t);
  const accepted = new Map();
  accept = async (host, _target, version, options) => {
    const operation = { id: options.operationId, version, state: options.phase === "commit" ? host === "worker-0" ? "succeeded" : "failed" : "running", prepared: true, error: "candidate restart failed" };
    accepted.set(host, operation);
    if (operation.state === "succeeded") Object.assign(participants.find((item) => item.host.id === host).host, { ompwebVersion: target, hostVersion: 13 });
    return { operation };
  };
  readStatus = async (host) => receipt(accepted.get(host), participants.find((item) => item.host.id === host).host.ompwebVersion);
  await assert.rejects(upgradePlannedHosts(id), { code: "host_upgrade_failed" });
  const plan = getUpgradePlan(id);
  assert.equal(plan.state, "recovery-required");
  assert.deepEqual(plan.hosts.map((host) => host.stage), ["ready", "failed"]);
});

test("resuming a host phase reuses the persisted operation rather than starting a second update", async (t) => {
  const plan = fixture(t, 1);
  Object.assign(plan, { state: "updating-hosts" });
  Object.assign(plan.hosts[0], { stage: "updating", commitRequested: true, operationId: "87654321-1234-4234-8234-123456789012" });
  store(plan);
  Object.assign(participants[0].host, { ompwebVersion: target, hostVersion: 13 });
  readStatus = async () => receipt({ id: plan.hosts[0].operationId, version: target, state: "succeeded" });
  accept = async () => { throw new Error("Must not restart an acknowledged operation"); };
  assert.equal((await upgradePlannedHosts(id)).state, "ready");
});

test("an interrupted dispatch retries the same operation identity after server restart", async (t) => {
  const plan = fixture(t, 1);
  plan.state = "updating-hosts";
  Object.assign(plan.hosts[0], { stage: "updating", commitRequested: true, operationId: "87654321-1234-4234-8234-123456789012" });
  store(plan);
  let accepted;
  readStatus = async () => accepted ? receipt({ ...accepted, state: "succeeded" }) : receipt(null, "0.7.1");
  accept = async (_host, _target, version, options) => {
    assert.equal(options.operationId, plan.hosts[0].operationId);
    accepted = { id: options.operationId, version, state: "running" };
    Object.assign(participants[0].host, { ompwebVersion: target, hostVersion: 13 });
    return { operation: accepted };
  };
  assert.equal((await upgradePlannedHosts(id)).state, "ready");
  assert.equal(accepted.id, plan.hosts[0].operationId);
});

test("stored approval does not bypass expiry, and discarded plans leave no artifacts", async (t) => {
  const plan = fixture(t, 1);
  plan.expiresAt = new Date(Date.now() - 1).toISOString();
  store(plan);
  await assert.rejects(approveUpgradePlan(id, { planId: id, force: true }), { code: "plan_expired" });
  removeUpgradePlan(id);
  assert.equal(getUpgradePlan(id), null);
});

test("replaying stored approval still rejects changed release and host inventory", async (t) => {
  fixture(t, 1);
  writeFileSync(join(dirname(upgradePlanPath(id)), "identity.json"), JSON.stringify({ snapshot: "previous inventory", release: "previous release" }), { mode: 0o600 });
  await assert.rejects(approveUpgradePlan(id, { planId: id, force: true }), { code: "plan_changed" });
  assert.equal(getUpgradePlan(id).state, "prepared");
});

test("sessions that start or stop while the plan is on screen do not void an approval that covers them", async (t) => {
  const plan = fixture(t, 1);
  delete plan.approved;
  store(plan);
  participants[0].sessionProcesses = 2;
  participants[0].sessionIds = ["01b7c0de-0001-7001-a001-000000000001", "01b7c0de-0001-7001-a001-000000000002"];
  await assert.rejects(approveUpgradePlan(id, { planId: id, force: false }), { code: "plan_changed" }, "sessions the plan did not name need a plan that asks for Force");
  assert.equal((await approveUpgradePlan(id, { planId: id, force: true })).approved.force, true);
});

test("a matching recovery-required operation prevents cutover immediately", async (t) => {
  const plan = fixture(t, 1);
  plan.hosts[0].operationId = "87654321-1234-4234-8234-123456789012";
  store(plan);
  readStatus = async () => receipt({ id: plan.hosts[0].operationId, version: target, state: "running", recoveryRequired: true, error: "stop response lost" });
  accept = async () => { throw new Error("An uncertain stop must never start another update"); };
  await assert.rejects(upgradePlannedHosts(id), { code: "host_upgrade_failed" });
  assert.equal(getUpgradePlan(id).state, "recovery-required");
});

test("approved artifact A stays bound to host dispatch after release metadata switches to B", async (t) => {
  fixture(t, 1);
  const inventory = participants.map(({ host }) => ({
    id: host.id, version: host.ompwebVersion ?? null, protocol: host.hostVersion,
    maintenance: host.apiVersion ?? null,
  }));
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  writeFileSync(join(dirname(upgradePlanPath(id)), "identity.json"), JSON.stringify({
    inventory, snapshot: hash(JSON.stringify(inventory)), release: hash(JSON.stringify({ compatibility: { min: 13, max: 13 }, pin: approvedPin })), pin: approvedPin,
  }), { mode: 0o600 });
  await approveUpgradePlan(id, { planId: id, force: true });
  metadataDigest = "b".repeat(64);
  metadataPackageDigest = "b".repeat(64);
  let operation;
  readStatus = async () => receipt(operation, participants[0].host.ompwebVersion);
  accept = async (_host, _target, version, options) => {
    assert.deepEqual(options.releasePin, approvedPin);
    operation = { id: options.operationId, version, state: options.phase === "commit" ? "succeeded" : "running", prepared: true };
    if (options.phase === "commit") Object.assign(participants[0].host, { ompwebVersion: target, hostVersion: 13 });
    return { operation };
  };
  assert.deepEqual(getApprovedReleasePin(id), approvedPin);
  assert.equal((await upgradePlannedHosts(id)).state, "ready");
});

test("resuming rejects a valid manifest substituted under another approval fingerprint", async (t) => {
  fixture(t, 1);
  const identityPath = join(dirname(upgradePlanPath(id)), "identity.json");
  const identity = { release: createHash("sha256").update(JSON.stringify({ compatibility: { min: 13, max: 13 }, pin: approvedPin })).digest("hex"),
    pin: { ...approvedPin, assets: { "ompweb-linux-x64.tar.gz": "b".repeat(64) } } };
  writeFileSync(identityPath, JSON.stringify(identity), { mode: 0o600 });
  assert.throws(() => getApprovedReleasePin(id), /fingerprint/);
  await assert.rejects(upgradePlannedHosts(id), /fingerprint/);
});

test("a changed package digest invalidates approval even when binary digests are unchanged", async (t) => {
  fixture(t, 1);
  const inventory = participants.map(({ host }) => ({
    id: host.id, version: host.ompwebVersion ?? null, protocol: host.hostVersion,
    maintenance: host.apiVersion ?? null,
  }));
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  writeFileSync(join(dirname(upgradePlanPath(id)), "identity.json"), JSON.stringify({
    snapshot: hash(JSON.stringify(inventory)), release: hash(JSON.stringify({ compatibility: { min: 13, max: 13 }, pin: approvedPin })), pin: approvedPin,
  }), { mode: 0o600 });
  metadataPackageDigest = "b".repeat(64);
  await assert.rejects(approveUpgradePlan(id, { planId: id, force: true }), { code: "plan_changed" });
});

for (const [label, mode] of [["missing", "missing"], ["duplicated", "duplicate"], ["invalid", "invalid"]]) test(`a ${label} ompweb.tgz asset is refused for a package install`, async (t) => {
  fixture(t, 1);
  removeUpgradePlan(id);
  packageAssetMode = mode;
  const previousPackageDir = process.env.OMP_WEB_PACKAGE_DIR;
  process.env.OMP_WEB_PACKAGE_DIR = join(tmpdir(), "coordinator-package-install", "node_modules", "@kahme247", "ompweb");
  try {
    await assert.rejects(prepareUpgradePlan(id, target, "0.7.1"), { code: "release_integrity" });
  } finally {
    if (previousPackageDir === undefined) delete process.env.OMP_WEB_PACKAGE_DIR;
    else process.env.OMP_WEB_PACKAGE_DIR = previousPackageDir;
  }
});

for (const [label, mode] of [["missing", "missing"], ["duplicated", "duplicate"], ["invalid", "invalid"]]) test(`a binary-only plan ignores a ${label} ompweb.tgz asset`, async (t) => {
  fixture(t, 1);
  const binaryPin = { version: target, releaseRepo: approvedPin.releaseRepo, assets: approvedPin.assets, runner: approvedPin.runner };
  writeIdentity(binaryPin);
  packageAssetMode = mode;
  await approveUpgradePlan(id, { planId: id, force: true });
  assert.deepEqual(getApprovedReleasePin(id), binaryPin);
});

test("replacing only the external runner invalidates approval while the web archive stays unchanged", async (t) => {
  fixture(t, 1);
  const pin = approvedPin;
  const inventory = participants.map(({ host }) => ({
    id: host.id, version: host.ompwebVersion ?? null, protocol: host.hostVersion,
    maintenance: host.apiVersion ?? null,
  }));
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  writeFileSync(join(dirname(upgradePlanPath(id)), "identity.json"), JSON.stringify({
    snapshot: hash(JSON.stringify(inventory)), release: hash(JSON.stringify({ compatibility: { min: 13, max: 13 }, pin })), pin,
  }), { mode: 0o600 });
  runnerDigest = "c".repeat(64);
  await approveUpgradePlan(id, { planId: id, force: true });
  assert.deepEqual(getApprovedReleasePin(id), pin);
  runnerDigest = "d".repeat(64);
  await assert.rejects(approveUpgradePlan(id, { planId: id, force: true }), { code: "plan_changed" });
  assert.deepEqual(getApprovedReleasePin(id), pin, "approved runner A survives refreshed metadata B");
});

test("a later host preparation failure never commits an earlier prepared host", async (t) => {
  fixture(t);
  const operations = new Map(), commits = [], cancellations = [];
  accept = async (host, _target, version, options) => {
    if (options.phase === "commit") commits.push(host);
    if (options.phase === "cancel") cancellations.push(host);
    const operation = { id: options.operationId, target: "ompweb", version, state: "running" };
    operations.set(host, operation);
    return { accepted: true, operation };
  };
  readStatus = async (host) => {
    const operation = operations.get(host);
    return operation ? receipt({ ...operation, ...(host === "worker-0" ? { prepared: true } : { state: "failed", error: "Windows runner preflight failed" }) }, "0.7.1") : receipt(null, "0.7.1");
  };
  await assert.rejects(upgradePlannedHosts(id), { code: "host_upgrade_failed" });
  assert.deepEqual(commits, []);
  assert.ok(cancellations.includes("worker-0"));
  assert.equal(getUpgradePlan(id).state, "failed");
});

test("same-id inventory drift after approval refuses any host mutation", async (t) => {
  fixture(t);
  participants[1].host.ompwebVersion = "0.6.0";
  let dispatched = false;
  accept = async () => { dispatched = true; throw new Error("Unapproved inventory was dispatched"); };
  readStatus = async () => receipt(null, "0.7.1");
  await assert.rejects(upgradePlannedHosts(id), { code: "plan_changed" });
  assert.equal(dispatched, false);
});

for (const driftAt of ["prepare", "commit"]) test(`unchanged host protocol drift during ${driftAt} prevents server cutover`, async (t) => {
  fixture(t, 2, true);
  let operation, commits = 0;
  accept = async (host, _target, version, options) => {
    assert.equal(host, "worker-0");
    if (options.phase === driftAt) Object.assign(participants[1].host, { hostVersion: 10, ompwebVersion: "0.6.0" });
    if (options.phase === "commit") {
      commits++;
      Object.assign(participants[0].host, { hostVersion: 13, ompwebVersion: target });
    }
    operation = { id: options.operationId, version, prepared: true, state: options.phase === "commit" ? "succeeded" : "running" };
    return { operation };
  };
  readStatus = async () => receipt(operation, participants[0].host.ompwebVersion);
  await assert.rejects(upgradePlannedHosts(id), { code: "plan_changed" });
  assert.equal(commits, driftAt === "commit" ? 1 : 0);
  assert.equal(getUpgradePlan(id).state, driftAt === "commit" ? "recovery-required" : "failed");
});
