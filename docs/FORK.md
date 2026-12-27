# ompweb fork (`rode-a-code/ompweb`)

This fork tracks [ompweb-dev/ompweb](https://github.com/ompweb-dev/ompweb) and ships its built package from the `releases` branch instead of npm.

## What the fork adds

- On-device session cache, offline app shell and installed-app resume, plus a phone layout with a one-row composer.
- Cached workspaces in the sidebar, session opens that do not wait for the full host list, load timing diagnostics in Settings, and sidebar pins in every sort mode.
- Fork release packaging (`releases` branch, `rode-v*` tags, `ompweb.tgz`) and the npm-based updater disabled by default.
- Agent tools (sessions messaging each other, GitHub tools) on by default with a chain limit of 25. Upstream: off, 5. Settings files that still hold upstream's defaults are read as the fork's; a choice saved since v0.9.0-rode.18 is kept (`defaultsVersion` in `omp-web-settings.json`).

## Install and update

Node 24 or newer is required.

```bash
npm install -g https://github.com/rode-a-code/ompweb/raw/releases/ompweb.tgz
```

Run the same command to update, then restart ompweb. The branch holds one commit with the newest package, `ompweb.tgz.sha256` and a README naming the version.

Both launchers set `OMP_WEB_DISABLE_AUTOUPDATE=1` unless it is already set. That turns off the ompweb updater and what is gated by it: linked-host ompweb updates, host recovery and upgrade plans. Under this default "Update omp" (and "Update omp automatically") stays on, because omp builds do not come from npm; the launchers mark it with `OMP_WEB_ALLOW_OMP_UPDATE=1`. Setting `OMP_WEB_DISABLE_AUTOUPDATE=1` yourself turns both off; `=0` turns everything back on.

## Releasing

Keep `publish.yml` and `prerelease.yml` disabled in this fork's Actions settings. Pushing an upstream-style `v*` tag would run the npm publish workflow, and a `main` push could publish a binary prerelease. Never push `v*` tags and never use `git push --tags`; push only the `rode-v*` tag you mean to release.

GitHub Actions is off in this fork, so a release is the `releases` branch, published by `scripts/release-fork.sh`. `rode-release.yml` is ready for when Actions is turned on: on `rode-v*` tags (or by hand with a tag input) it checks the tag equals `rode-v<package version>`, runs `npm ci`, packs the package, renames the tarball to `ompweb.tgz`, writes `ompweb.tgz.sha256`, and creates the latest GitHub Release with both files and the matching `CHANGELOG.md` section as notes.

1. Add a `CHANGELOG.md` section headed `## [v<version>]` (for example `## [v0.9.0-rode.2]`) and bump the version:

   ```bash
   npm version --no-git-tag-version <version>
   ```

2. Commit the release on `owner/main`, then publish it (`--dry-run` builds and pushes nothing):

   ```bash
   bash scripts/release-fork.sh
   ```

   It builds the package, pushes `owner/main` and the `rode-v<version>` tag, and replaces the `releases` branch with one new commit, so old packages do not pile up in clones.

## Merging upstream

```bash
git fetch upstream --tags
git switch owner/main
git merge v0.9.0
npm ci
npm test
```

Replace `v0.9.0` with the upstream tag being merged. Resolve conflicts, bump the fork version (`<upstream version>-rode.1`, or the next `-rode.N`), add its changelog section, then run Verify PR on `owner/main` before tagging:

```bash
gh workflow run verify-pr.yml --repo rode-a-code/ompweb --ref owner/main
```

After Verify PR passes, tag and push as in "Releasing" above. Do not push upstream `v*` tags or use `--tags`.
