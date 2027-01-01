# Rules for this fork (rode-a-code/ompweb)

- **Leave no old builds behind.** A build takes 440 MB and its omp runner 325 MB. Whoever makes a build removes the ones it replaces, in the same task:
  - Keep what runs, the version of main and of the preview, and one version to go back to. Older ones come back from the GitHub releases.
  - On the owner's server `D:/drives/projects/automations/prune-ompweb-builds.ps1` does this (`-DryRun` lists); the roll-out runs it. Check its last line, and run it by hand after installing a build any other way.
  - A worktree and its branch go once merged. Delete its `node_modules` junction first, or the removal can empty the real folder.
  - Test servers, browser profiles, screenshots and scratch files go when the check is done.
  - Never delete a folder a process runs from, nor the runner of the version the host daemon started with: it starts new sessions from there.
- **Tests must not harm the machine.** On 1 January 2027 one test file took 29 GB and froze the host daemon with every running session. Two things can do that: a failed `assert.equal` of two page elements that prints the whole page, and Bun 1.4.2, which loops in jsdom.
  - Always `npx bun test`, never plain `bun test`: the `bun` on the PATH can be older than the project's.
  - Run tests from the repo root, so `bunfig.toml` loads `tests/memory-guard.mjs`: it ends a test process at 6 GB. Never take it out or raise it to get a test through: find what loops or prints. Tests with a page import `tests/setup-dom.mjs`, whose `assert.equal` names elements briefly.
  - One test file or one suite at a time on a machine, each with a timeout.
  - After a test run was cut off (timeout, killed session), look for processes it left and stop them. A test that starts a process gives it an end of its own (`FIXTURE_LIFETIME` in `lib/hosts/update-fixture.test-helper.mjs`).
- Work, releases and upstream merges: `docs/FORK.md`. On the owner's server read `D:/drives/projects/ompweb-qa/README.md` before building, testing or rolling out.
