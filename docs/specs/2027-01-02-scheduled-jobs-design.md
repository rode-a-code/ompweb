# Scheduled jobs

Status: accepted (2027-01-02). Mock: `ompweb-mocks/round3/out/shots/claude/{desk,phone}/scheduled.png`.

## Intent
The user writes a prompt once and ompweb runs it at set times, in a session, without a browser open. One page shows every job, when it runs next, how the last run went and the past runs. The wake-ups sessions set for themselves (`lib/wakeups/`) are listed there too.

Not in this version: agents creating jobs through a tool, a job in a session the user picks, monthly schedules, pool placement, attachments, slash commands in a job's prompt (the header before it makes them plain text; the form says so when the prompt starts with `/`), archiving old job sessions.

## Job
`lib/jobs/types.ts` (shared with the browser, pure):

```ts
type JobSchedule =
  | { kind: "days"; days: number[]; time: string }   // 0 = Sunday … 6, at least one; "HH:MM"
  | { kind: "every"; minutes: number }               // 5 … 10080
  | { kind: "once"; at: number };                    // epoch ms
interface JobInput {
  name: string;            // 1-80 characters, one line
  prompt: string;          // 1-20000 characters
  schedule: JobSchedule;
  timeZone: string;        // IANA; "days" is read in it
  where: "new" | "same";   // a new session each time, or the job's own session again
  hostId: string; cwd: string;
  model?: { provider: string; modelId: string }; thinkingLevel?: string;
  tells: "always" | "changed" | "failed" | "never";
  catchUp: boolean;        // the server (or the host) was off: run once when it is back, or skip
  maxMinutes: number | null;  // 1 … 1440, default 30
  maxCost: number | null;     // $, 0.01 … 1000, default 2
}
interface Job extends JobInput { id; createdAt; updatedAt; paused: boolean; anchorAt: number; nextAt: number | null; sameSessionId: string | null }
type JobRunState = "starting" | "running" | "worked" | "failed" | "skipped";
interface JobRun { id; jobId; slotAt: number; startedAt; endedAt: number | null; state: JobRunState; late: boolean; manual: boolean; begun: boolean; waiting: boolean; unchanged: boolean; result: string | null; sessionId: string | null; hostId: string; cost: number | null }
```
At most 100 jobs. A finished "once" job stays in the list with `nextAt` null ("Done").

**Time zone.** The form sends the browser's zone and names it under "When"; editing keeps the job's zone unless the user presses "Use this device's time zone". The page names the zone beside the time only when the job's zone differs from the browser's. A server in Germany and a phone in India therefore never guess.

`lib/jobs/schedule.ts` (pure, no Temporal: browsers run it too): `nextRunAt(schedule, timeZone, after, anchor): number | null`.
- `days`: the next listed weekday at `time` in `timeZone`, strictly after `after`. A clock time that does not exist (spring) runs at the first moment after the gap; one that exists twice runs once, the first time.
- `every`: `anchor + n * minutes`, strictly after `after`; the anchor (`anchorAt`) is the time the schedule was created or changed.
- `once`: `at` if it is after `after`, else null. A time in the past is refused only when the schedule is new or changed, so a finished job can still be renamed.

## Store
`lib/jobs/store.ts`: `<agent dir>/omp-web/jobs.sqlite` through `openSharedSqlite(…, { ownerOnly: true })`, tables `jobs` and `job_runs` (`UNIQUE (job_id, slot_at, manual)`), same shape as `lib/wakeups/store.ts`: reading never creates the file, change listeners, `storeVersion`. Main and preview share it.
- **Admission is one transaction** (`BEGIN IMMEDIATE`): read the job, check that it is not paused and `next_at` is the slot, insert the run with a lease, set the next `next_at`. The second server finds the slot gone. So a slot starts at most once.
- **Lease.** The run row carries `lease_id`, `lease_at`; its server renews it on every look (15 s) and on its own 20 s timer while runs are held, so one slow look costs no run its lease. A lease older than 90 s is free: another server (or this one after a restart) takes the run over. Every later write to the run is conditional on the lease.
- One active run per job: a slot that comes due while the job still runs is recorded as `skipped` ("The run before it was still going").
- Kept: the newest 50 runs of a job.

## Runner
`lib/jobs/runner.ts`, started in `instrumentation.node.ts` after the wake-ups, with injected clock, timer and session operations for tests, one timer with a 60 s ceiling (15 s while a run is active), and the same error rules as `lib/wakeups/runner.ts` (nothing escapes as a rejection).

1. **Due.** `next_at <= now`. Late is more than 5 min after the slot. Late and `catchUp` false: record one `skipped` ("ompweb was off") and go to the first slot after now, however many were missed. Late and `catchUp`: one run, whatever the number of missed slots, `late: true`. While the job's host is offline nothing is admitted: the slot stays due and becomes late by the same rule (without `catchUp` it is skipped once it is late).
2. **Session.** `where: "new"`, or `"same"` whose stored session is proven gone or archived: `startNewRpcSession(host, cwd)` and the name (`<job name> · <date>`; for `same` the job name) under `withPendingCommand`. The session id goes on the run row (conditional on the lease) before anything is sent; a server that lost the lease meanwhile ends its empty session and stops. A crash before that write leaves an empty session without a prompt, which the daemon ends; the take-over starts another one. An error fails the run with its message and ends the empty session. The session gets the worker mark (below).
   `"same"` while that session works, compacts, has queued messages or waits for an answer: the run stays `starting` and looks again; nothing is queued into the session. After 60 min, or when the next slot is due, it ends failed ("Its session was busy").
   Model and thinking level are set before every prompt, so an edited job takes effect in its own session too.
3. **Prompt.** Through the message outbox (`runOutboxCommand`, `outbox_add`, `scope: outboxScope()`, mode `prompt`, entry id `job-<run id>`, owner `JOB_OUTBOX_OWNER = "omp-web:job"`, advisor false). `deliver` keeps a live child's own advisor flag for this owner as it does for wake-ups, so a job never replaces a running session's process. Jobs do not pause with Agent tools. A repeated add is answered from its receipt, so a take-over never prompts twice. For `same` the session's usage total is read just before (`readSessionUsage` until `complete`) and kept on the row as `cost_before`; for a new session it is 0.
   Message origin: kind `job`, `{ id, runId, name, dueAt, late?, manual? }`, accepted without payload like a wake-up, rendered as a source card "Scheduled job" with the name, the header split off (`lib/message-origin.ts`, the card, the held bubble, the queue chip).
   Text: `[Scheduled job "<name>", due <local iso>. Sent by omp-web, not typed by the user. Nobody is watching: decide small things yourself. End your last answer with one line: "Result: <one short sentence>", "No change: <one short sentence>" or "Failed: <one short sentence>".]`, blank line, the prompt. The name is written with `JSON.stringify` (the header regexp matches a JSON string, as the session header does), the time in the job's zone with its offset. With `tells: "changed"` and an earlier worked run, a last paragraph quotes that run's final answer (kept on its row, at most 2000 characters): `Last time (<local iso>) you reported:`.
4. **The end of a run** is decided by one function, live and after a take-over alike. Frames (`tapSessionFrames`: `session_settled`, `prompt_error`, `process_exit`, `agent_end`, dialogs) only make it look at once; they never decide, since a server that did not send the prompt does not get them all. A look reads:
   - **The outbox entry** through a new export `outboxEntryState(id)` → `{ state, error, mayHaveBeenSent, sessionId, settlement } | null`. Held: still `starting`. Delivered with settlement `none` (the user took it out of the queue): failed "Its prompt was removed", no notification. Failed and not `mayHaveBeenSent`: failed with its error. Failed with `mayHaveBeenSent`: as delivered; only a proven absence of the message (not in the child, not in the transcript, child settled or gone) fails it.
   - **The live child**, resolved as `liveChild` in `lib/outbox-handoff.ts` does (exported for both): a missing wrapper here proves nothing. Settled = `isSettled !== false`, no `hasPendingAsyncWork`, not streaming, not compacting, no queued message (the rule `editMessage` uses). An offline host or an unanswered question ends nothing: look again.
   - **The transcript** (`host.sessionOps.readContext`, earlier history included): this run's user message, found by `clientMessageId` `job-<run id>` or `origin.job.runId`; its presence sets `begun` and `begun_at`. A live session without a file yet (omp writes it with the first answer) with a `delivered` entry settled `native` counts as begun all the same: the clock runs, Stop and the limits abort, a settled child starts the quiet clock. The answer is the last assistant message after it and before the next prompt of someone else that ends the run's turn; such a prompt ends it only once the answer so far is finished, errored or aborted, before that it steers the run's turn (omp-web's resume prompt after a restart always steers). The transcript is read only where it can decide something: before the beginning, on Stop, a limit due, or a child not simply working.
   Ended when begun and (settled, or no child anywhere). `stopReason` `error` or `aborted`: failed with its message ("Stopped" for `aborted`); a finished answer: worked or failed by rule 6; no finished answer with the child gone for 2 min: failed "The session stopped before it finished"; settled without any answer after the message: failed "No answer".
5. **Limits**, on each look of a begun run: minutes since `begun_at` less the time it waited (`waited_ms` on the row, plus any gap past one lease since the last look: time nobody looked is no working time), and the session's cost minus `cost_before` (subagents count; a 404 is 0 for a new session; an incomplete read is read on before it is used; an error is unknown and stops nothing; a `same` job with a cost limit waits for a readable starting cost before the prompt goes out). Over a limit: the session is stopped (rule **Stop**), failed "Stopped after 30 min" / "Stopped at $2.00". A limit never aborts once someone else's message follows the run's (it ends the run without the abort), and waits while the computer cannot be reached. The run's `cost` is its own: the session's total minus `cost_before`, unknown when either is. The clock stands still and the page shows "Waiting for your answer" while `isAwaitingInput()`. `abort` is only ever sent to a begun run whose message is the session's current turn (no other prompt after it).
6. **Result.** The last line of the final answer that starts with `Result:`, `No change:` or `Failed:` (markdown emphasis around it ignored); `Failed:` makes the run failed, `No change:` sets `unchanged`. Without such a line: worked, with the first non-empty line of the answer, markdown stripped. Clipped to 200 characters. Cost and end time are stored with it.

**Run now** (`manual`): admits a run at the current time without touching `next_at`; also for a paused or finished job; refused (409 `job_running`) while one is active. **Stop**: before the run has begun `outbox_remove` (409 `outbox_dispatched`: it is beginning, look again and abort), after that the session is stopped: `abort`, then five seconds for omp to report the session quiet; still busy (a background subagent goes on): its omp process is killed for good (`destroyAndWait(reason, true)` through the wrapper, on whatever computer it runs; opening the session later starts omp again, auto-resume does not). The run ends only once the session is stopped; a refused abort or kill is tried again on the next look. Failed "Stopped by you", or "Stopped by you; its computer could not be reached" when the computer is offline. **Pause** keeps an active run going; `nextAt` null while paused, computed from now on resume (nothing is caught up). **Delete**: refused while a run is active (409); removes the runs' rows, not their sessions.

Session moves: `onSessionMove` updates run rows and `sameSessionId`. A removed host: its jobs stay, shown as "Its computer is no longer linked", and do not run. Deleting or archiving a session by hand leaves the run row; opening it says the session is gone.

## Sessions of jobs in the sidebar
Every session a job creates gets the worker mark (`setSessionWorkerMarked`), so it sits in the collapsed "Workers" row instead of filling the list; the user can take the mark off.

## Notifications
New type `job` in `NOTIFICATION_TYPES` (on by default, its own switch in Settings → Notifications): title = job name, body = result ("Failed: …" for a failed run, shown as red as an `error`). `always`: every end; `changed`: failed, or worked and not `unchanged`; `failed`: failed only; `never`: none. `skipped` and a run the user stopped tell nothing.
- **Once, from the right server.** The end of a run sets `notify` on its row. The server that is the host's notifier (`isNotifier(run.hostId)`) claims it with a conditional update (`notified_at`) and publishes; after 60 s any server may.
- **Payload:** `job: { id, name, failed, hostId, cwd }` beside the session id (empty when the start failed). Tag and history id `job:<job id>`. It opens the run's session, or without one `/?view=scheduled&job=<id>` (`&job=` exists for this).
- **Levels:** the job's own choice wins: `levelAllows` and `levelSilences` let `job` through like `resetUsed`. A device with notifications off stays silent.
- **Lock:** `isProtectedEvent`, the live frames, push and history also check the payload's folder, so a job in a protected place is as silent as its session.
- **Instead of the session's own:** `completed` and `error` of a session are not sent while a job run of the session is active (its `session_id` is on the run row, written only once the session was found ready), or ended within the last 60 s (read from the store in `publishNotifications` of `rpc-manager`, never throwing; a waiting run names no session, so the user's own turn is theirs). A run that ends by the same look that first sees it begun is marked begun at its end, so the mute after the end holds. Questions (`input`) still are. The completion sound of an open chat stays.

## API
| Route | |
|---|---|
| `GET /api/jobs` | `{ jobs: (Job & { lastRun, activeRun })[], wakeups: { id, sessionId, sessionName, hostId, dueAt, createdAt, note }[], wakeupsPaused, serverTimeZone, now }` |
| `POST /api/jobs` | `JobInput` → `{ job }`; 400 `invalid_job` with `field`; cwd checked with the host's `validateCwd` |
| `GET /api/jobs/[id]` | `{ job, runs }`, newest first |
| `PATCH /api/jobs/[id]` | whole `JobInput`; `next_at` is computed again only when schedule, zone or `once` time changed |
| `DELETE /api/jobs/[id]` | |
| `POST /api/jobs/[id]` | `{ action: "run" \| "stop" \| "pause" \| "resume" }` → `{ job }` |

Lock: both routes `filtered`. A job is hidden while its folder (`view.path`) or its own session is; a run (also as `lastRun`/`activeRun`, without which the job still shows) while its session is; wake-ups while theirs is. A hidden id answers 423 like any locked thing, and so do creating in and moving to a hidden folder. The page empties and loads again when the lock closes or opens. The runner never looks at the lock.

Changes call `notifyRunningChange({ refreshSessionList: true })` in this process; the other server's writes are seen through `data_version` on the next look.

## Page
`components/scheduled/`: `ScheduledPage.tsx` (loading, list, selection), `JobDetails.tsx`, `JobForm.tsx`, `lib/jobs/format.ts` (pure texts: schedule, next run, last run, result of a run) and `lib/jobs/client.ts`. Loaded with `dynamic()`.

It lies over `<main>`, where the chat stays mounted and inert as under Settings, but the sidebar stays, with "Scheduled" marked (on a phone the page fills the screen). `AppShell` gets one state for both, `overlay: { kind: "settings"; tab } | { kind: "scheduled"; jobId: string | null } | null`, and a derived `overlayOpen`: every place that tests `settingsTab` today is decided for both pages. In particular `covered` of `ChatWindow` and `.settings-view` in `useKeyboardShortcuts` (otherwise Escape on the page stops the agent behind it), presence (`useNotifications`), the right panel, bell and top panels (hidden under both), the drawer gesture.
Opening a session closes it. Back, Escape and the phone's back gesture go one step: unsaved form (asks) → details → list (phone) → closed. Opened from a "Scheduled" row above "Settings" in the sidebar footer (same look; `CalendarClock`; a small red dot while a job's last run failed and the page was not opened since) and from the command palette.
React state is the truth. `?view=scheduled[&job=<id>]` is read once at start and mirrored by one effect that keeps `session` and `host`; restoring the last session at start does not close the page.

- **Header:** serif title "Scheduled", "Things your sessions do on their own.", button "New job".
- **Rows:** name; "Every day at 08:00 · New session each time" (`tells: "changed"`: "Only tells you if it changed" instead of the place); right: "Next tomorrow 08:00", "Next in 4h" (under 12 h for `every`), "Paused by you", "Running now", "Waiting for your answer", "Done"; below it "Last run worked" / red "Last run failed" with a triangle / "No change last time" / "Skipped last time" / "Not run yet". Sorted by next run; running first; paused and done last, dimmed. Wake-ups: the session's name, "Once, set by the session itself · Wakes this session".
- **Details:** Edit, Pause/Resume, Run now (Stop while running, asks with a second tap); "…" with Duplicate and Delete (confirm dialog); name, prompt (six lines, "Show all"); facts in two columns: Runs, Where (with folder and host), Tells you, Model, If the server was off, Stops after; Past runs: icon, result, "Today 08:00 · worked · 48s · $0.09" ("ran late", "failed" red, "skipped", "started by you"), a tap opens the session; "Show more" after 10. Wake-up: note, time, Wake now, Cancel (second tap), Open session.
- **Form** (in the details' place; on a phone full page): name, prompt, "When" (Every day, Chosen days, Every few hours, Once) with its fields, "Where" (new session each time, the same session again), workspace select (sidebar's workspaces; default the current one), model and thinking ("Default model" first), "Tells you", "If the server was off", "Stop after" (minutes and $, each can be off). Under "When" a live line: "Next run: tomorrow 08:00". Errors under their field. Leaving with changes asks.
- **Desktop** (from 900 px of main width): list left, details right, each scrolls alone, the first row selected. **Phone:** list as cards; a tap shows the details as their own view with a back arrow (the mock puts them below the list; with more than a few jobs they would be off the screen). Targets at least 44 px.
- Empty: one sentence, "New job", and three examples that fill the form (Morning brief, Watch something for changes, Weekly review).
- **Data:** loaded on open, again on each `running` channel frame that names one of its sessions, after each action, when the tab becomes visible, and every 30 s while visible. Relative times re-render each minute. A failed load keeps what is shown and says so with Retry. Every loading state has its final height (no jumping).
- All strings in the five locales.

## Tests
Pure: `schedule` (weekdays, zones east and west of the server, both clock changes, `every` anchor), result line, formats, input validation. Store: two connections admit one slot once, lease take-over, skipped rows, pruning. Runner with fakes: on time, late with and without catch-up, offline host, overlap, limits, standing clock while waiting, take-over in each state without a second prompt, a failed run whose prompt the other server sent, `mayHaveBeenSent`, a busy own session, stop before and after the beginning, the user writing in the session meanwhile, error paths, notification choices and their single sending. Routes: validation, lock. Page: list, details, form, empty, error.
