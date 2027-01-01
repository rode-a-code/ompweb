# Opening a saved chat: check the copy, load only what is missing

Status: approved by the owner (2027-01-01) for 0.9.0-rode.33. Second version, after review: the copy is compared by its content, not by file position.

## Intent
A chat this device opened before is on screen in ~30 ms from IndexedDB, but stays read-only until the server's whole answer arrived: median 2 s, p75 4.5 s (434 opens, 22 Dec - 1 Jan; server read 174 ms, other waiting ~570 ms, download ~580 ms; median 155 KB compressed). The browser now sends a fingerprint of its copy, and the server leaves out what the copy already holds: nothing changed -> ~1 KB; the chat grew -> the new messages; anything else, and every doubt -> the whole answer, as today.

The copy only completes the answer: what `loadSessionFull` handles afterwards (`d`) is the same whole `SessionData` as today, so catch-up, outbox, live state, lock and error paths do not change.

## Measured
Session tree in the answer: 1403 KB (352 KB gzip) in a 91 MB chat whose messages are 54 KB (20 KB gzip); 1734 KB (475 KB gzip) in a 64 MB chat. Kept tree nodes carry their whole entry (52 tool results = 939 KB); the browser draws 40 characters of each. Every turn end (`?meta=1`) sends it again.

## Fingerprint = content
- Rows: lowercase hex SHA-256 of `JSON.stringify([entryIds.slice(0, count), messages.slice(0, count)])`. Tree: the same of `JSON.stringify(tree)`.
- The browser computes both from the very object it stores, when it stores it. The server computes them from the rows and tree it just built for this request (built as today: same index, same projection, same image handling). Equal hash = equal displayed content, whatever happened to the file, ids, journal lines, ompweb version or image files in between. `JSON.stringify(JSON.parse(x))` of server JSON is stable; a difference only costs a whole answer.
- No file position, inode, version or "last message id" is part of it, and nothing is remembered between requests on the server.

## `GET /api/sessions/[id]`
Optional parameters; an old daemon ignores the options and answers whole.
- `tree=slim`: each tree node's `entry` is cut to `{type, id, parentId, timestamp}`, for messages plus `message: {role, content}` with `content` the whitespace-collapsed text cut to 60 characters. `label`, `compressedEntryIds`, `branchPreview` stay. `BranchNavigator`, the only reader in the browser, draws the same (its preview cuts at 40). Without the parameter the tree is as today (native clients). Works with `meta=1` too.
- `saved=<count>.<rows hash>.<tree hash>` (`^[1-9]\d{0,8}\.[0-9a-f]{64}\.[0-9a-f]{64}$`, anything else is ignored; also ignored with `meta=1`).
  - first `count` rows of the built context have that hash -> `context.messages`/`entryIds` hold only the rows after them, and the answer carries `savedCount: count`. Context metadata (model, goal, todo phases, client message ids), `info`, `leafId` are always sent in full.
  - only then, and the built tree has the tree hash -> `tree: []` and `savedTree: true`.
  - `info.messageCount` / `firstMessage` are those of the whole context.
  - The answer is `Cache-Control: no-store`.
- Options on `SessionReadOptions`: `slimTree?: boolean`, `saved?: { count, rows, tree }`; the work happens in `readSession` on the session's host. `hub.ts validResult`: `savedCount`/`savedTree` only when `saved` was sent, `savedCount` equal to the sent count, `savedTree` only with `savedCount`.
- Server-Timing: zero-length span `saved-used` (in `LOAD_SPANS`) when `savedCount` is in the answer.

## Browser
- `lib/session-cache.ts`: `storeContext` adds `check?: { count, rows, tree }` to the record of a whole copy (never a `partial` one), hashed with `crypto.subtle` (absent outside secure contexts -> no check, whole answers as today). `getCachedContext` returns it. No IndexedDB version change.
- `hydrateFromCache` puts `{ sid, data, check }` into a ref (`savedCopyRef`); cleared on session change and once the server answered.
- `loadSessionFull`, only with `showLoading`:
  - as today and before any waiting: sequence bump, `position`, state request, timers;
  - wait for `hydrationRef`, at most 250 ms; then the same guards as after the fetch (alive, session, sequence, run);
  - capture the saved copy once; send `tree=slim` always and `saved` when it has a check;
  - `completeSavedAnswer(answer, saved)` (new pure module `lib/saved-session.ts`): no `savedCount` -> the answer; else a NEW object with saved rows + new rows (and the saved tree for `savedTree`), only if the saved copy has exactly `savedCount` rows, the answer's two arrays have equal length and no id repeats; otherwise null -> the same request once more without `saved`, through the same status handling and guards.
  - Saved message objects are reused, so rows on screen do not render again. Nothing may move when the copy turns live.
- `loadSessionFast`: meta request with `tree=slim`.
- Nothing else in the hook or in catch-up knows about the check.

## Session list
The list's ETag covers the whole body (rows, running sessions, pins, marks, categories, levels, lock).
- The sidebar stores the answer's text and ETag in one record (`{ id: "list", body, etag, savedAt }`) when it would keep the validator itself (`sessionsEtagRef` set after the accepted answer) and no lock hides sessions; otherwise the rows as today, without a validator. `parseCachedList` reads both forms; locking drops a body that names a hidden session anywhere (rows or running).
- First load after starting: wait for the saved list at most 250 ms; with a saved body, send its ETag as `If-None-Match`. Saved body + ETag live in a local variable of that load, used only while `liveRowsRef` is false. A 304 to it parses the saved body and runs the path of a 200, `matchLockAnswer` included; `sessionsEtagRef` is set only after the body was accepted, by the rules of a 200. A 304 without that variable behaves as today.
- `categoriesAt`, `levelsAt`, `epoch` are read after the wait. Everything that clears `sessionsEtagRef` also makes the saved one unusable for a load that has not been answered.
- Painting before the answer still uses rows, pins and categories only, never running state.

## Not in this change
Workspaces list, subagent history, sending while the copy is unconfirmed, prefetching chats, skipping the server's read of an unchanged file.

## Checks
- Unit, server: for a fixture with tools, images, compaction, journal lines and branches, every cut point: answer + copy deep-equals the whole answer; edited text, repeated id, journal line leaving the path, branch switch, compaction, shorter chat, wrong count -> whole; tree equal/different; garbage parameter; slim tree draws the same navigator labels; old daemon answer; hub validation.
- Unit, browser: hash equals the server's for the same answer; partial copy has no check; unchanged, grown, inconsistent answer -> second request; slow IndexedDB; 401/404/423/offline with `saved`; a run started during the wait; list: saved body + 304, aborted first request then 304, lock between save and load.
- Live: phone and desktop; chat unchanged / grown while closed / edited / compacted / branch-switched elsewhere / running / locked / offline; 91 MB-type chat; layout shift 0 when the copy turns live; time before and after.
