# Notification levels and the session lock

Two features that mark sessions and workspaces. Both find a workspace's mark through `workspaceMarkKeys(place)`
(`lib/workspace-mark.ts`, pure, used by server and browser): the key the sidebar groups by first, plus the folder key of
a pool project, so a mark survives joining a pool. A mark is stored under the first key and found under any.

A live session is not in a list until its file exists, and a new worktree session's folder is not its repository. So
`AgentSessionWrapper` keeps its workspace from the start (`workspacePlace`: the pool project, or `projectRoot` /
`projectKey` as `validateCwd` returned them), and marks are resolved from the list entry, else the wrapper's place, else
its host and cwd. `getRunningRpcSessions()` entries stay as they are.

## Part 1: notification levels

Level of a session or workspace: `"all" | "attention" | "off"`; absent = default. The first one that is set wins:
session, then its workspace, then the app's own setting (per device, unchanged).

| Level | Effect on a device that has notifications enabled |
|---|---|
| default | the device's own types |
| `all` | every type, whatever the device's types say |
| `attention` | only `input` and `error` |
| `off` | nothing |

- A device with `enabled: false` stays silent at every level. `test` and `resetUsed` (no session) ignore levels.
- **Silenced events stay in the bell list, already read**, so they do not add to its number. History is written when any
  enabled device has the type on by its own types or by level `all`. Read when written: on screen in a tab (as today),
  or silenced by `off`/`attention`; unread otherwise.
- The completion sound plays only when the effective level allows `completed` (default and `all`: the sound setting
  decides as before).
- The agent's `notify` tool counts as `completed`: with `attention` or `off` nothing is shown and the tool answers
  `Notifications are turned off for this session`.
- The sidebar's "finished, not opened" mark is not a notification and does not change.

### Files

- `lib/notification-levels.ts` (pure): `NotificationLevel`, `NOTIFICATION_LEVELS`, `NotificationLevels { sessions:
  Record<string, NotificationLevel>; workspaces: Record<string, NotificationLevel> }`, `effectiveLevel(levels, sessionIds,
  workspaceKey): NotificationLevel | null`, `levelAllows(level, type, deviceTypes): boolean`, a tolerant parser, and the
  pure changes (set, forget, move).
- `lib/notification-level-registry.ts`: `<agent dir>/omp-web/notification-levels.json`, built like
  `lib/session-category-registry.ts` (locked read-modify-write, atomic rename, damaged file refuses the update, unknown
  fields kept). `forgetNotificationLevels(ids)` on delete and archive, `moveNotificationLevel(from, to)` on
  `onSessionMove`, both beside the category calls.
- `PATCH /api/notification-levels` `{ sessionId, level | null }` or `{ workspace, level | null }`; answers the whole
  `NotificationLevels`. `GET /api/sessions` carries `notificationLevels` (session entries of listed sessions only).
- `AgentSessionWrapper.publishNotifications` (`lib/rpc-manager.ts`) computes the level from the session's ids, its aliases
  and its workspace (from the cached list entry, else the wrapper's own cwd and host) and passes it to
  `publishNotification(event, { level })`; `routeNotification` applies it per device.
- Browser: `lib/notification-level-store.ts` after `lib/session-category-store.ts` (optimistic, ordered writes).
  Menu entry "Notifications" in the "…" menu of session and workspace rows: a group of four radio items (Default, All,
  Only questions and errors, Off), the current one checked. Default names what applies now when a workspace sets it
  ("Default (workspace: Off)"). A small crossed-out bell beside the name of a row set to `off`.
  `ChatWindow` (sound) and `runHostTool` (`notify`) read the store.

## Part 2: the lock

### What the owner gets

- "Protect" / "Unprotect" in the "…" menu of a session or workspace. A session in a protected workspace is protected.
- A lock button at the top of the left sidebar. Without a PIN the first tap sets one. Unlocked: one tap locks. Locked: a
  tap asks for the PIN.
- While locked, protected sessions and workspaces are not in the list, tabs, search, palette, archive, bell, usage
  tables or navigation history; the server refuses them; the browser's stored copies are deleted.
- The locked button shows how many protected sessions work (dot and number) and a mark when one waits for an answer.
  Nothing protected is notified to a locked device, not even neutrally.
- Unlocking counts for one browser. It ends by the button, after N minutes without use (default 30, Settings), on a
  restart of ompweb, and when the PIN changes elsewhere.
- Work goes on while locked: runs, wake-ups, GitHub watches, held messages on the server.
- Limits (documented): this hides things in ompweb. Session files, omp in a terminal, and names or links already
  written into other sessions' transcripts stay readable. Notification cards already shown stay when no page of that
  browser is open at the moment it locks.

### Identity of a browser

`requestOwner(request)` (`lib/web-auth.ts`): the sign-in cookie, so one browser. No new cookie. Without a sign-in
password (or behind a trusted proxy) all browsers are one owner: they lock and unlock together (README).
`EventStreamConnection` gets `owner` as a constructor option (`GET /api/events`, the browser link); a `POST /api/events`
from another owner than the connection's is answered like an unknown connection.

### Wire types

`lib/session-lock-types.ts` is the contract between server and browser: `LockSummary`, `LockStatus`, `LockFrame`,
`LockRequest`, the error codes. `GET /api/sessions` and `GET /api/projects` carry `lock: LockSummary`, the state their
rows were filtered under. (No `remainingMs` or counts there: the session list has an ETag over its body.)

### State: `lib/session-lock.ts` (server; imports neither rpc-manager nor the host index)

File `<agent dir>/omp-web/session-lock.json`, mode 0600, written like the categories file:
`{ version: 1, pinHash, autoLockMinutes: number | null, sessions: string[], workspaces: string[] }`.
Re-read when its mtime or size changes, so the reset command reaches a running server. A damaged file keeps the last good
copy and logs; with none, the lock is off and the file is never overwritten.

```ts
lockConfigured(): boolean
lockMarks(): { sessions: ReadonlySet<string>; workspaces: ReadonlySet<string> }
autoLockMinutes(): number | null                       // null = never
isOwnerUnlocked(owner: string | undefined): boolean    // true without a PIN; undefined owner = locked
isAnyoneUnlocked(): boolean                            // true without a PIN
unlockRemainingMs(owner): number | null
setupPin(owner, pin); unlockOwner(owner, pin); changePin(owner, pin, next)   // throw LockError { code, status, retryAfterMs? }
lockOwner(owner); touchOwner(owner)
setAutoLockMinutes(n); setSessionProtected(id, on); setWorkspaceProtected(keys, on)
inheritSessionProtection(from, to); forgetSessionProtection(ids)
onLockChange(listener: (change: { locked: string[] | "all" | null }) => void): () => void
  // after marks, PIN or an owner's state changed; `locked`: owners that lost access now ("all" but the one that changed the PIN)
```

- PIN: 4 to 12 digits, stored with `hashPassword`. Five wrong PINs in a row (all browsers together) start a wait of 30 s
  that doubles with every further wrong one up to one hour; a right PIN resets the count. Tries during the wait are
  refused without being checked. `change-pin` counts the same way.
- Unlocked owners live in memory (`globalThis` registry) with the time of last use. One timer locks the owner that
  expires first. `touchOwner` is called only by the explicit `touch` op: polling and live streams are not use.
- A new PIN hash (changed here or by the command) locks every other owner.

`ompweb reset-pin` (`bin/omp-web-reset-pin.js`, in the launcher, the binary and `--help`): reads a new PIN like
`hash-password` reads a password and writes its hash. Marks stay, every browser is locked. It refuses when no PIN is set.

### Who is protected: `lib/session-lock-view.ts` (server)

```ts
protectsSession(id: string): boolean                            // own mark (any registry key of a moved session), or its workspace's
protectsPlace(place: MarkedPlace): boolean                      // a session, archive, project or running row
protectsPath(hostId: string | undefined, path: string): boolean
lockViewFor(owner): LockView | null                             // null = nothing to hide: no PIN, no marks, or unlocked
  // LockView: { session(id), place(MarkedPlace & { id?: string }), path(hostId, path) } → true = hide
lockSummaryFor(owner): LockSummary; lockStatusFor(owner): LockStatus
lockedResponse(): Response                                      // 423 { error, code: "session_locked" }
```

- All synchronous, over the cached raw lists (accessors added to `lib/hosts/session-index.ts`) and live wrappers. Shared
  lists are never filtered: pins, outbox, wake-ups, watches, resume and the title generator read them.
- `protectsPath`: the longest known workspace root or session cwd containing the path decides, so a separate project
  inside a protected folder is its own. `<root>-worktrees/…` and a pool clone's `.<clone>_worktrees/…` belong to `<root>`
  (as `lib/hosts/local-host.ts:132` and `lib/hosts/pool-starts.ts` build them). Archive rows, which only have a cwd, use it.

### Enforcement

1. **Gate: `lib/session-lock-routes.ts`.** One table with every key of `ROUTE_MODULES`:
   `"open"` (holds no session data), `"filtered"` (the handler uses `lockViewFor`), or a function
   `(request, params, method) => LockTargets | Promise<LockTargets>` with `LockTargets = { sessions?: string[]; paths?:
   { hostId?: string; path: string }[]; workspaces?: MarkedPlace[] }`; an extractor that needs the JSON body reads a clone
   of the request, and only on the routes and methods that take ids or paths there. `lockGate(key, request, params)` runs
   in `server/app.ts` after the params are known, before `dispatch`. It returns at once when `lockViewFor` is null, and
   423 when any target is hidden. An id no list and no wrapper knows is looked up with `hostForSessionId`; when that throws
   (a host is offline) the handler decides. A test fails when a route is missing from the table.
   Routes whose ids hide behind other names: `sessions/archive` POST (`key`), `hosts/sessions/unload` (`ch`), `projects`
   PATCH (`updates[].cwd | poolId + projectId`), `agent/new` (`cwd`, or the pool project), `notifications/answer`, `mcp`,
   `worktrees`, `git/*`, `file-index`, `files/[...path]`.
2. **Filters** in the handlers that list: `sessions` (rows, running, pins, workers, categories, levels; `?id=`),
   `sessions/search`, `sessions/messages/search`, `sessions/archive`, `projects` (GET, and the lists PATCH/POST answer
   with), `hosts` and `hosts/sessions` (pool project names and paths), `hosts/[id]/maintenance?sessions=1` if its rows
   name sessions or folders, `usage` (rows of protected workspaces out, totals kept), `notifications/history`,
   `session-categories`, `cwd/browse`. History while locked: clear-all removes only what is visible; PATCH and DELETE of a
   hidden entry are ignored (its id starts with the session id).
3. **Commands.** The HTTP gate covers `agent/[id]`; `lib/browser-link.ts` `onCommand` answers 423 **before** `runOnce`, so
   the refusal is never replayed for that `rid`. `runAgentCommand` itself is not gated: the server's outbox uses it.
   Link uploads and other link messages that name a session or host path are checked in the same place.
4. **Live channels** (`lib/event-stream-hub.ts`), per connection owner:
   - `running`: the first frame is the `lock` frame, then `running`. On every lock change: `lock` frame, then a fresh
     filtered `running` frame, then `sessions-changed` with `refreshSessionList: true`. A count that changed sends a `lock`
     frame too; a frame equal to the last one apart from `remainingMs` is not sent. `running`, `exitedSessions` and
     `sessions-changed` leave protected ids out while locked.
   - `session` and `file`: 423 `session_locked` on subscribe; ended when that owner locks.
   - `hosts`: pool project names filtered as in 2.
   - `host-tools`: `subscribeHostToolCalls(listener, accepts)`; rpc-manager sends a protected session's call only to
     listeners that accept it, counts only those, and rejects calls left without one when a lock starts.
5. **Notifications** (`lib/notification-hub.ts`): the presence and device routes remember each `deviceId`'s owner (memory;
   after a restart everyone is locked anyway). For a protected session, devices **and** presence are first reduced to
   eligible ones (owner unlocked), then routed as today. Before each push attempt eligibility is checked again, and the
   push TTL is at most the remaining unlock time. History: read when on screen in an eligible tab or silenced by its
   level, unread otherwise.
6. **Agent tools**: for a source session that is not protected, while nobody is unlocked: `list_sessions` leaves
   protected sessions out, `send_to_session` answers `Session not found` (checked before the confirmation and inside
   `deliver`), `new_session` in a protected folder is refused. Protected sessions see everything.
7. **Inheritance**: fork, branch and the runner's `new_session` of a protected session mark the new id in
   `refreshIdentityAfterSessionChange` before the running broadcast (never for `switch_session`); so does a session
   created by the agent tool `new_session` from a protected one. `onSessionMove` marks the new id too: the original
   transcript stays on disk, so both ids stay protected. Archive keeps
   the mark; delete forgets it. A new chat opened in the browser is protected only by its workspace.

`POST /api/lock` answers `LockStatus`. `auto-lock` and `protect` need a PIN and an unlocked owner. The route is `"open"`
in the table and never logs a PIN.

### Held messages in the browser

423 is treated like a 5xx: the message stays and is tried again (`lib/event-stream-worker.ts`, `public/sw.js`, the
link's command reply, aborted-upload clean-up).

### Browser

- `lib/lock-store.ts`: the last `LockStatus`, a local deadline (`now + remainingMs`), `isHidden(sessionId)` (locked and in
  `ids`), the actions, and `localStorage["omp-web:lock"] = { configured, unlocked, deadline, ids }`, shared by this
  browser's tabs (`storage`). At the deadline, and first thing on `visibilitychange`/`pageshow` when it has passed, the
  page locks itself without waiting, then asks `GET /api/lock`. Use (pointer, key, wheel, touch) sends `touch` at most
  once a minute while unlocked.
- **Answers are matched to the state**: a `/api/sessions` or `/api/projects` answer with `lock.unlocked` true is dropped
  (and read again) while this page is locked; one with `lock.unlocked` false locks the page first. Reads in flight when a
  lock starts are aborted.
- **First paint**: with a PIN set and the stored state locked or its deadline over, cached rows in `ids` and the cached
  projects are not used.
- **On lock** the page, in this order:
  1. keeps in memory, for the unlock: the selected session if hidden, the running ids that are hidden;
  2. leaves a hidden session, a new chat in a protected workspace, a selected protected workspace (Explorer, Git,
     terminal and file panels with it); closes file tabs and pending file/URL dialogs that belong to hidden sessions or
     protected workspaces, and open archive, search, palette and message-search views;
  3. stops drawing tabs in `ids` (they stay in storage) and skips them in navigation history and "last opened";
  4. closes system notifications and toasts of hidden sessions;
  5. deletes the stored list and projects and every stored context of a hidden id (keys end with `:<session id>`),
     queued and scheduled writes included, and refuses writes for hidden ids from then on;
  6. reads the lists again.
- **Marks survive**: pruning of unread marks, recent runs, expanded workspaces, pins, last opened and pane state skips
  hidden ids; workspace pruning does not run while locked. Hidden ids leave the "was running" set without counting as
  finished; on unlock, those no longer running count as finished then.
- **On unlock**: lists are read again, tabs return, and the remembered session is opened if nothing else was.
- A session link to a hidden session goes to the start page; the chat hook treats 423 as locked, not as an error, and
  does not retry it. While locked, moving workspaces up and down is off (hidden ones would lose their place).
- Drafts and held messages stay stored and are not shown.
- `components/LockButton.tsx` (sidebar header) and `components/PinDialog.tsx` (set, enter, change; numeric keypad on
  phones, wrong PIN and waiting time in the dialog). Choosing "Protect" without a PIN opens the set dialog first and then
  protects. A small lock beside the name of a protected row while unlocked; "Protected by its workspace" is shown
  disabled on a session its workspace protects.
- Settings → System → "Lock": set or change the PIN, "Lock after" 5, 10, 15, 30, 60, 120, 240 minutes or never.
- Nothing in the sidebar header changes its size between the states.
