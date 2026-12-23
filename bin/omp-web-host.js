#!/usr/bin/env node
"use strict";

// This fork releases from GitHub, not npm: keep the npm-based updater off unless OMP_WEB_DISABLE_AUTOUPDATE is set. omp's
// own updates stay on under this default (lib/update-policy.ts).
if (process.env.OMP_WEB_DISABLE_AUTOUPDATE === undefined) {
  process.env.OMP_WEB_DISABLE_AUTOUPDATE = "1";
  process.env.OMP_WEB_ALLOW_OMP_UPDATE ??= "1";
}

// `ompweb host`: link this machine to a main omp-web so sessions can run here (lib/hosts/host-cli.ts).
//   ompweb host login --url <url>   reads the host token from stdin
//   ompweb host [--allow-http]      dials the saved server and keeps the link up (http:// is accepted without the flag for loopback)

// eslint-disable-next-line @typescript-eslint/no-require-imports
require("./node-version").exitIfUnsupportedNode();

// The daemon finds its runner from here (lib/omp/omp-cli.ts), not from whatever cwd it was started in.
process.env.OMP_WEB_PACKAGE_DIR ??= module.require("node:path").join(__dirname, "..");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const jiti = require("jiti").createJiti(__filename);
jiti.import("../lib/hosts/host-cli.ts").then(
  ({ runHostCli }) => runHostCli(process.argv.slice(2)).then((code) => process.exit(code)),
  (error) => {
    console.error(`ompweb host: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
