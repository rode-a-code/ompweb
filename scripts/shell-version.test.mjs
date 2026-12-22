import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const { SHELL_VERSION_TOKEN, shellVersion, stampServiceWorker } = await import("./shell-version.ts");

const worker = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const INDEX = '<!doctype html><link rel="stylesheet" href="/assets/index-aaaa1111.css"><script src="/assets/client-bbbb2222.js"></script>';
const BUNDLES = ["index.html", "assets/client-bbbb2222.js", "assets/index-aaaa1111.css"];

test("the shell version is the first 12 hex digits of a sha256, the same for the same build", () => {
  const version = shellVersion(INDEX, BUNDLES);
  assert.match(version, /^[0-9a-f]{12}$/);
  assert.equal(shellVersion(INDEX, [...BUNDLES]), version);
  assert.equal(shellVersion(INDEX, [...BUNDLES].reverse()), version, "the order the bundler lists its outputs in is not part of the build");
});

test("a changed page or a changed bundle name is a new shell version", () => {
  const version = shellVersion(INDEX, BUNDLES);
  assert.notEqual(shellVersion(INDEX.replace("bbbb2222", "cccc3333"), BUNDLES), version);
  assert.notEqual(shellVersion(INDEX, BUNDLES.map((name) => name.replace("bbbb2222", "cccc3333"))), version);
  assert.notEqual(shellVersion(INDEX, [...BUNDLES, "assets/chunk-dddd4444.js"]), version);
});

test("the page and the bundle names cannot trade text to collide", () => {
  assert.notEqual(shellVersion("ab", ["c"]), shellVersion("a", ["bc"]));
});

test("public/sw.js carries the token exactly once and stamping replaces it with the version", () => {
  const version = shellVersion(INDEX, BUNDLES);
  const stamped = stampServiceWorker(worker, version);
  assert.equal(worker.split(SHELL_VERSION_TOKEN).length - 1, 1);
  assert.ok(!stamped.includes(SHELL_VERSION_TOKEN));
  assert.ok(stamped.includes(`const VERSION = "${version}";`));
  assert.equal(stamped.length - version.length, worker.length - SHELL_VERSION_TOKEN.length, "nothing else changed");
});

test("stamping refuses a worker without exactly one token, which would cache nothing or the wrong version", () => {
  assert.throws(() => stampServiceWorker("self.addEventListener();", "0a1b2c3d4e5f"), /exactly once, found 0/);
  assert.throws(() => stampServiceWorker(`${SHELL_VERSION_TOKEN} ${SHELL_VERSION_TOKEN}`, "0a1b2c3d4e5f"), /exactly once, found 2/);
});
