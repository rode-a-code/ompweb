# ompweb fork (`rode-a-code/ompweb`)

This fork tracks [ompweb-dev/ompweb](https://github.com/ompweb-dev/ompweb) and ships its built package from the `releases` branch instead of npm.

## What the fork adds

- On-device session cache, offline app shell and installed-app resume, plus a phone layout with a one-row composer.
- Cached workspaces in the sidebar, session opens that do not wait for the full host list, load timing diagnostics in Settings, and sidebar pins in every sort mode.
- Fork release packaging (`releases` branch, `rode-v*` tags, `ompweb.tgz`), and an in-app updater that installs this fork's releases instead of npm's `@kahme247/ompweb`.
- Wake-ups: a session can wake itself later (`wake_me`, `cancel_wakeup`), part of the agent tools. Not in upstream.
- Scheduled jobs: prompts that run at set times with their own history (`lib/jobs/`, `components/scheduled/`, `docs/specs/2027-01-02-scheduled-jobs-design.md`). Not in upstream.
- Lock: sessions and workspaces marked "Protect" are hidden and refused by the server until a browser enters the PIN (`lib/session-lock*.ts`, `docs/specs/2027-01-01-session-lock-design.md`). Not in upstream: a new API route from a merge needs its entry in `lib/session-lock-routes.ts`.
- Notification levels per session and workspace (`lib/notification-level*.ts`). Not in upstream.
- Prompt timeline: the bars beside the chat list only typed prompts, with count, search and jump (`components/PromptTimeline.tsx`, `docs/specs/2027-01-01-prompt-timeline-design.md`). Replaces upstream's `ChatMinimap`, which is deleted here.
- Running sessions: count in the sidebar's Host resources header, list inside it, under the host they run on. Not in upstream.
- Opening a saved chat checks the copy by its content and loads only what is missing (`lib/saved-check.ts`, `lib/saved-session.ts`, `docs/specs/2027-01-01-saved-copy-check-design.md`); the saved session list is checked by its ETag. Not in upstream.
- Tabs above the chat can be moved (`components/SessionTabs.tsx`), `show_image` takes a caption per image, compaction messages are folded. Not in upstream.
- Cache comparison: the cache panel and the model picker show what each model would cost in this chat (`lib/prompt-cache.ts`, `lib/recent-models.ts`, `docs/specs/2027-01-02-cache-comparison-design.md`). Not in upstream.
- Agent tools (sessions messaging each other, GitHub tools) on by default with a chain limit of 25. Upstream: off, 5. Settings files that still hold upstream's defaults are read as the fork's; a choice saved since v0.9.0-rode.18 is kept (`defaultsVersion` in `omp-web-settings.json`).

## Install and update

Node 24 or newer is required.

```bash
npm install -g --allow-remote=all https://github.com/rode-a-code/ompweb/raw/releases/ompweb.tgz
```

The branch holds one commit with the newest package, `ompweb.tgz.sha256` and a README naming the version.

From v0.9.0-rode.19 on, ompweb offers new releases itself: Settings → System → "Update and restart", and a notice when one is out. The check reads this fork's latest GitHub release; the update installs its `ompweb.tgz`, pinned to the digest GitHub lists, and the omp runner the release notes name (`omp: <repo> <tag>`), and puts the old version back if the new one does not start. Linked hosts update from the same release. Up to rode.18 the updater was off, so those installs need the command above once, then a restart.

`--allow-remote=all` is for npm 12, which refuses to install from an address without it; npm 11 warns that it doesn't know the flag and installs anyway.

`OMP_WEB_DISABLE_AUTOUPDATE=1` turns off both the ompweb updater and "Update omp". rode.5 to rode.18 set it themselves together with `OMP_WEB_ALLOW_OMP_UPDATE=1`, and installed services saved both; while the second one is there, both are ignored. rode.2 to rode.4 saved the first one alone: remove that line from the service's environment to get updates.

## Releasing

Keep `publish.yml` and `prerelease.yml` disabled in this fork's Actions settings. Pushing an upstream-style `v*` tag would run the npm publish workflow, and a `main` push could publish a binary prerelease. Never push `v*` tags and never use `git push --tags`; push only the `rode-v*` tag you mean to release.

`scripts/release-fork.sh` publishes the `releases` branch (the install command's package) and pushes the `rode-v*` tag. That tag starts `rode-release.yml` in GitHub Actions, whose GitHub Release is what the in-app updater reads, so an update shows up a few minutes after the script. The workflow (also by hand with a tag input) checks the tag equals `rode-v<package version>`, runs `npm ci`, packs the package, renames the tarball to `ompweb.tgz`, writes `ompweb.tgz.sha256`, and creates the latest GitHub Release with both files and the matching `CHANGELOG.md` section plus the `omp:` line as notes.

1. Add a `CHANGELOG.md` section headed `## [v<version>]` (for example `## [v0.9.0-rode.2]`) and bump the version:

   ```bash
   npm version --no-git-tag-version <version>
   ```

2. Commit the release on `owner/main`, then publish it (`--dry-run` builds and pushes nothing):

   ```bash
   bash scripts/release-fork.sh
   ```

   It builds the package, pushes `owner/main` and the `rode-v<version>` tag, and replaces the `releases` branch with one new commit, so old packages do not pile up in clones.

## Old builds

Keep the running build and one to go back to; remove the rest in the task that replaced them (`.omp/RULES.md`). Every version stays available as a GitHub release.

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
