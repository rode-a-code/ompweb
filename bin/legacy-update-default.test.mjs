import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("./legacy-update-default.js", import.meta.url));

function runWith(env) {
  const base = { ...process.env };
  delete base.OMP_WEB_DISABLE_AUTOUPDATE;
  delete base.OMP_WEB_ALLOW_OMP_UPDATE;
  const result = spawnSync("node", ["-e", `
    require(${JSON.stringify(script)});
    process.stdout.write(JSON.stringify({
      disable: process.env.OMP_WEB_DISABLE_AUTOUPDATE ?? null,
      allow: process.env.OMP_WEB_ALLOW_OMP_UPDATE ?? null,
    }));
  `], { encoding: "utf8", env: { ...base, ...env }, timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

for (const [label, env, expected] of [
  ["no marker leaves both variables alone", { OMP_WEB_DISABLE_AUTOUPDATE: "1" }, { disable: "1", allow: null }],
  ["a marker other than 1 leaves both variables alone", { OMP_WEB_DISABLE_AUTOUPDATE: "1", OMP_WEB_ALLOW_OMP_UPDATE: "true" }, { disable: "1", allow: "true" }],
  ["the legacy marker clears both variables", { OMP_WEB_DISABLE_AUTOUPDATE: "1", OMP_WEB_ALLOW_OMP_UPDATE: "1" }, { disable: null, allow: null }],
  ["the legacy marker clears itself even without a disable value", { OMP_WEB_ALLOW_OMP_UPDATE: "1" }, { disable: null, allow: null }],
]) test(label, () => {
  assert.deepEqual(runWith(env), expected);
});
