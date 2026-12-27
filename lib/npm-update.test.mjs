import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { checkNpmUpdate, detectInstallMethod } = await import("./npm-update.ts");
const { isNewerVersion } = await import("./version-compare.ts");
const { installCommand } = await import("./release-repo.ts");
const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const LATEST_RELEASE_URL = "https://api.github.com/repos/rode-a-code/ompweb/releases/latest";
const FORK_TARBALL_URL = "https://github.com/rode-a-code/ompweb/raw/releases/ompweb.tgz";
// Restored key by key: Bun on Windows writes process.env through to the OS, where os.homedir() reads USERPROFILE.
const oldProfile = process.env.USERPROFILE;
test.after(() => {
  if (oldProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldProfile;
});

/** A non-bun install directory plus an enabled updater; restores fetch and the environment after the test. */
function updateEnvironment(t) {
  const original = {
    fetch: globalThis.fetch,
    disabled: process.env.OMP_WEB_DISABLE_AUTOUPDATE,
    packageDir: process.env.OMP_WEB_PACKAGE_DIR,
  };
  delete process.env.OMP_WEB_DISABLE_AUTOUPDATE;
  process.env.OMP_WEB_PACKAGE_DIR = join(tmpdir(), "ompweb-npm-update-test", "node_modules", "@kahme247", "ompweb");
  t.after(() => {
    globalThis.fetch = original.fetch;
    for (const [key, value] of [["OMP_WEB_DISABLE_AUTOUPDATE", original.disabled], ["OMP_WEB_PACKAGE_DIR", original.packageDir]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("recognizes newer npm package versions", () => {
  assert.equal(isNewerVersion("0.2.1", "0.2.0"), true);
  assert.equal(isNewerVersion("1.0.0", "0.9.9"), true);
  assert.equal(isNewerVersion("0.2.0", "0.2.0"), false);
  assert.equal(isNewerVersion("0.1.9", "0.2.0"), false);
});

test("only treats a stable build as newer than the matching prerelease", () => {
  assert.equal(isNewerVersion("0.2.0", "0.2.0-beta.1"), true);
  assert.equal(isNewerVersion("0.2.0-beta.2", "0.2.0"), false);
  assert.equal(isNewerVersion("latest", "0.2.0"), false);
});

test("orders prereleases by semver identifiers", () => {
  assert.equal(isNewerVersion("0.9.0-rode.19", "0.9.0-rode.18"), true);
  assert.equal(isNewerVersion("0.9.0-rode.18", "0.9.0-rode.19"), false);
  assert.equal(isNewerVersion("0.9.0-rode.19", "0.9.0-rode.19"), false);
  assert.equal(isNewerVersion("0.9.0-rode.10", "0.9.0-rode.9"), true);
  assert.equal(isNewerVersion("0.9.0-rode.9", "0.9.0-rode.10"), false);
  assert.equal(isNewerVersion("0.10.0-rode.1", "0.9.0-rode.25"), true);
  assert.equal(isNewerVersion("0.9.0-rode.25", "0.10.0-rode.1"), false);
  assert.equal(isNewerVersion("0.2.0-beta.1", "0.2.0-beta"), true);
  assert.equal(isNewerVersion("0.2.0-beta", "0.2.0-beta.1"), false);
});

test("a non-OK release check is not cached", async (t) => {
  updateEnvironment(t);
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return calls === 1
      ? Response.json({ tag_name: "rode-v999.0.0" }, { status: 503 })
      : Response.json({ tag_name: "rode-v999.0.0" });
  };
  const failed = await checkNpmUpdate(false);
  assert.equal(failed.availableVersion, null);
  assert.equal(failed.updateAvailable, false);
  const next = await checkNpmUpdate(false);
  assert.equal(next.availableVersion, "999.0.0");
  assert.equal(next.updateAvailable, true);
  assert.equal(calls, 2);
});

test("checkNpmUpdate offers a newer fork release tag with the fork's install command", async (t) => {
  updateEnvironment(t);
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return Response.json({ tag_name: "rode-v999.0.0" });
  };
  const status = await checkNpmUpdate(true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, LATEST_RELEASE_URL);
  assert.equal(status.currentVersion, packageJson.version);
  assert.equal(status.availableVersion, "999.0.0");
  assert.equal(status.updateAvailable, true);
  assert.equal(status.installMethod, "npm");
  assert.equal(status.updateCommand, installCommand("npm"));
  assert.ok(status.updateCommand.includes(FORK_TARBALL_URL), status.updateCommand);
  assert.ok(!status.updateCommand.includes("@kahme247/ompweb"), status.updateCommand);
});

test("checkNpmUpdate never offers an upstream-style v tag", async (t) => {
  updateEnvironment(t);
  globalThis.fetch = async () => Response.json({ tag_name: "v9.9.9" });
  const status = await checkNpmUpdate(true);
  assert.equal(status.currentVersion, packageJson.version);
  assert.equal(status.availableVersion, null);
  assert.equal(status.updateAvailable, false);
  assert.equal(status.updateCommand, installCommand("npm"));
});

test("checkNpmUpdate offers nothing when the release request fails", async (t) => {
  updateEnvironment(t);
  globalThis.fetch = async () => Response.json({ tag_name: "rode-v999.0.0" }, { status: 503 });
  let status = await checkNpmUpdate(true);
  assert.equal(status.currentVersion, packageJson.version);
  assert.equal(status.availableVersion, null);
  assert.equal(status.updateAvailable, false);
  assert.equal(status.updateCommand, installCommand("npm"));
  globalThis.fetch = async () => { throw new Error("network unavailable"); };
  status = await checkNpmUpdate(true);
  assert.equal(status.currentVersion, packageJson.version);
  assert.equal(status.availableVersion, null);
  assert.equal(status.updateAvailable, false);
  assert.equal(status.updateCommand, installCommand("npm"));
});

test("detectInstallMethod routes bun-global installs to bun", () => {
  process.env.USERPROFILE = "C:\\Users\\khaled";
  assert.equal(detectInstallMethod("C:\\Users\\khaled\\node_modules\\@kahme247\\ompweb"), "bun");
  assert.equal(detectInstallMethod("C:\\Users\\khaled\\node_modules\\.bin\\omp-web.cmd"), "bun");
  // Mixed separators (Windows-style path on a POSIX host, e.g. CI) must classify identically.
  assert.equal(detectInstallMethod("C:/Users/khaled/node_modules/@kahme247/ompweb"), "bun");
});

test("detectInstallMethod falls back to npm for anything else", () => {
  process.env.USERPROFILE = "C:\\Users\\khaled";
  assert.equal(detectInstallMethod("C:\\Users\\khaled\\AppData\\Roaming\\npm\\node_modules\\@kahme247\\ompweb"), "npm");
  assert.equal(detectInstallMethod("C:\\Program Files\\nodejs\\node_modules\\@kahme247\\ompweb"), "npm");
  assert.equal(detectInstallMethod("D:\\OtherProjects\\omp-web"), "npm");
});
