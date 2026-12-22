# ompweb fork (`rode-a-code/ompweb`)

This fork tracks [ompweb-dev/ompweb](https://github.com/ompweb-dev/ompweb) and ships its built package from the `releases` branch instead of npm.

## What the fork adds

- On-device session cache, offline app shell and installed-app resume, plus a phone layout with a one-row composer.
- Cached workspaces in the sidebar, session opens that do not wait for the full host list, load timing diagnostics in Settings, and sidebar pins in every sort mode.
- Fork release packaging (`releases` branch, `rode-v*` tags, `ompweb.tgz`) and the npm-based updater disabled by default.

## Install and update

Node 24 or newer is required.

```bash
npm install -g https://github.com/rode-a-code/ompweb/raw/releases/ompweb.tgz
```

Run the same command to update, then restart ompweb. The branch holds one commit with the newest package, `ompweb.tgz.sha256` and a README naming the version.

Both launchers set `OMP_WEB_DISABLE_AUTOUPDATE=1` unless it is already set. That turns off the in-app updater and everything gated by it: omp updates, linked-host updates, host recovery and upgrade plans. Set `OMP_WEB_DISABLE_AUTOUPDATE=0` to turn it back on.

## Releasing

Keep `publish.yml` and `prerelease.yml` disabled in this fork's Actions settings. Pushing an upstream-style `v*` tag would run the npm publish workflow, and a `main` push could publish a binary prerelease. Never push `v*` tags and never use `git push --tags`; push only the `rode-v*` tag you mean to release.

GitHub Actions is off in this fork, so a release is the `releases` branch, published by hand (step 3). `rode-release.yml` is ready for when Actions is turned on: on `rode-v*` tags (or by hand with a tag input) it checks the tag equals `rode-v<package version>`, runs `npm ci`, packs the package, renames the tarball to `ompweb.tgz`, writes `ompweb.tgz.sha256`, and creates the latest GitHub Release with both files and the matching `CHANGELOG.md` section as notes.

1. Add a `CHANGELOG.md` section headed `## [v<version>]` (for example `## [v0.9.0-rode.2]`) and bump the version:

   ```bash
   npm version --no-git-tag-version <version>
   ```

2. Commit the release, then push `owner/main` and the tag:

   ```bash
   version="$(node -p 'require("./package.json").version')"
   git tag "rode-v$version"
   git push origin owner/main "rode-v$version"
   ```

3. Build and publish the package. The branch is replaced by one new commit, so old packages do not pile up in clones:

   ```bash
   npm run build && npm pack && mv kahme247-ompweb-*.tgz ompweb.tgz
   pkg="$(git hash-object -w --no-filters ompweb.tgz)"
   sum="$(sha256sum ompweb.tgz | git hash-object -w --stdin)"
   readme="$(printf 'ompweb fork %s. Install and update: see docs/FORK.md on owner/main.\n' "$version" | git hash-object -w --stdin)"
   tree="$(printf '100644 blob %s\t%s\n' "$readme" README.md "$pkg" ompweb.tgz "$sum" ompweb.tgz.sha256 | git mktree)"
   git push --force origin "$(git commit-tree "$tree" -m "release: $version"):refs/heads/releases"
   rm ompweb.tgz
   ```

   With Actions on, rerun or start the GitHub release for an existing tag by hand:

   ```bash
   gh workflow run rode-release.yml --repo rode-a-code/ompweb -f tag="rode-v$version"
   ```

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
