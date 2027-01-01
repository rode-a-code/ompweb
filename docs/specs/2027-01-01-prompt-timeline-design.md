# Prompt timeline: the owner's own prompts beside the chat

Status: proposed (2027-01-01), awaiting the owner's go. Replaces `components/ChatMinimap.tsx` (its rail mixes automated messages and falls back to assistant replies).

## Intent
The right-edge rail lists only prompts the owner typed: count at the top, a search field through them, rows with 2 lines of text, time and a mark on the current prompt, click/keyboard jump. It includes prompts not loaded in the chat view (hidden pre-compaction history), works on every branch view and remote host, and updates live while a prompt is sent or queued. On touch the same list opens from a tap target >= 40 px. Everything is an overlay: nothing in the chat moves.

## Own prompts (one shared rule)
- New pure module `lib/prompt-timeline.ts` (no DOM, no React, no Bun API; imported by daemon, route and browser).
- `isOwnPrompt(message)`: role `user`, no `origin`, no `branchSummary`, `attribution !== "agent"`, and text is not the usage-reset continuation ("Your usage limit has reset. Continue the task from where you stopped.", moved here from `MessageView.tsx`). Keeps typed steers and image-only messages (empty text + images; shown with an "Image" label).
- Excluded as not typed: origin messages (`session`/`github`/`wakeup`, `lib/message-origin.ts`, `OriginMessageView`), `branch_summary` entries (mapped in `lib/session-reader.ts` to `role: "user"` + `branchSummary: true`), `attribution: "agent"` user turns (omp agent-initiated sends; omp stamps `attribution` on every user message), and the usage-reset continuation. Compaction summaries and notices are role `custom`/`developer`, never in the rail.
- `promptPreview(message)`: text blocks joined, fences/headings/markdown markers stripped, whitespace collapsed, code-point-safe cut to 200 chars (same function server and client). Slash-command and file-mention prompts are stored expanded by omp; rows show the saved text.

## Source: every own prompt of the viewed branch
- Extend the existing route: `GET /api/sessions/[id]/context?prompts=1[&leafId=<id>]` -> `{ prompts: [{ entryId, timestamp, preview, hasImages }] }`, oldest first. `prompts=1` refuses `sync`, `boundary`, `shown` (400) and ignores defer flags.
- The route keeps `resolveSessionHostOr404` and calls the existing host op `readContext` with a new optional `ContextReadOptions.prompts: true` (plus `includePreCompaction: true` and defer flags for the legacy fallback). No new op name or `SESSION_OP_PARAMS` change: `options` already rides `readContext`.
- Daemon `readContext` with `prompts`: `getSessionPrompts(filePath, leafId)` in `lib/session-reader.ts`, reusing the incremental history index: `getSessionHistoryIndex(filePath, leafId, true)` (bounded LRU, suffix advance on append, rewrite detection, branch selection, compact metadata + byte ranges + journal `origin`). Candidates are `type === "message" && role === "user"` rows with no row `origin`; `readHistoryRanges` reads only those lines (retry on `isHistoryChange`, 413 when too large); parse, apply `isOwnPrompt`, `promptPreview`, message timestamp (entry timestamp fallback).
- Remote hosts: `hub.ts` `remoteSessionOps` forwards `options` unchanged; `validResult` for `readContext` accepts `{ prompts }` (array + row shape checks) as well as `{ context }`.
- Old daemons ignore `prompts` and return `{ context }` with pre-compaction history; the route maps `context.messages`/`context.entryIds` through the shared helpers. 404 (unsaved), 413, offline or failed read -> client falls back to prompts derived from loaded `messages` (no earlier rows).
- Branches: `useAgentSession` also returns `viewLeafId` (`catchUp.view().leafId`, null on the live tip). Client sends `leafId` only for a historical branch view; live tip stays unqualified so new prompts come from the file's current leaf. Branch switch reloads the list.
- Client reconciles server rows with `messages`/`entryIds`: `entryId` in `entryIds` is loaded (`messageIndex = indexOf`); missing while `hasCompaction && !showPreCompactionHistory` is an earlier-history row; missing otherwise is stale (rewound/edited) and dropped until refetch. Refetch on session/branch change and after history reload/edit.

## Jump, earlier history and the current prompt
- Loaded prompt: pending target `{ entryId, requestId }` handled like `useChatSearchHighlights`: `revealMessage(messageIndex)` widens the lazy render window and opens folds (false while pending; re-runs next render), then `follow.hold()`, find `[data-message-index="<index>"]` in the scroller, scroll 16 px below the top (smooth unless reduced motion), 1.5 s accent outline ring (none under reduced motion), mark active. Image-only prompts have no `[data-message-text]`; the row wrapper is the target.
- Pre-compaction prompt: call existing `togglePreCompactionHistory()` (same full-history load and notice), keep the target pending, reveal/scroll once its entryId appears; on failure drop it.
- Queued/held prompt: scroll to its held bubble (`data-held-id` added to `HeldMessageView`) or the chat bottom, mark active. Reader scrolling cancels a pending jump.
- Active prompt while scrolling: one read per rAF + 120 ms idle; take the first rendered `[data-message-index]` in the viewport, binary-search prompt messageIndex (last <= it); at bottom (`AT_BOTTOM_PX`) the last prompt (queued row included); a clicked prompt stays active until its jump lands.

## Component (`components/PromptTimeline.tsx`, replaces ChatMinimap)
- Mounted in ChatWindow's existing right overlay (`position: absolute; z-index: 30; pointer-events: none` wrapper): no flow change. Keep `MINIMAP_WIDTH` 36 px desktop column clearance (column does not move); add no clearance on mobile. Every panel is an overlay.
- Desktop (fine pointer): sampled vertical rail (max 20 bars in 70% of chat height at 11 px pitch, keeping first/last/active/pending; evenly sampled beyond), 2 px bars with existing `getBarWidth` widths; active/hover in accent/text tokens. Top handle button (count + search icon, >= 28 px) opens the panel. Bar hover keeps the existing tooltip (now 2-line preview + time); click jumps; drag scrub and Enter/Space stay. Arrows/Home/End move across bars; Alt+ArrowDown opens the panel with search focused; Escape closes.
- Touch (`useIsMobile()` or `(pointer: coarse)`): floating >= 44x44 px button at the right edge with the count (aria-label with count), overlay only, no column width change. Tap opens the same panel; no hover preview.
- Panel: overlay beside the rail on desktop, fixed + viewport-clamped on touch (visualViewport clamp like `SelectionMenu`); width min(360 px, 100vw - 24 px), max-height min(70vh, 70% of chat); tokens `--bg-panel`, `--border`, `--radius-card`, `--shadow-pop`, `--ease-out-warm`; existing fade/slide utilities. Header: count ("N prompts", "M of N" while filtering), search input (icon, clear, Escape clears then closes). Rows fixed-height (~56 px), windowed (visible slice + overscan): 2-line clamped preview, time (HH:MM today, date older, full date in title), current mark (accent bar + `aria-current`), matched substring `<mark>` in accent; queued marker; "Image" label. Empty: "No prompts match"; zero prompts hides rail/button. Search input is a combobox (`aria-activedescendant` listbox): Up/Down move selection and scroll it into view, Enter jumps and closes, Escape clears/closes; outside click closes; focus returns to the opener. Touch opens the list without focusing the input (no soft keyboard).
- i18n keys (`promptTimeline.*`) in all five locales (en, zh-CN, zh-TW, ja, cs); keep zh-TW key/placeholder parity.

## Live prompts (sent or queued)
- `messages` from `useAgentSession` already carries the optimistic first prompt, echoed/correlated messages (with `clientMessageId`) and confirmed messages; derive own prompts with the shared rule, memoized on `messages`.
- `heldMessages` (outbox) adds queued prompt/steer/follow-up rows without `origin`; drop a held row whose `clientMessageId` is already on a message (outbox sends `clientMessageId: entry.id` when correlated; fall back to text + createdAt for older omp) so a queued row becomes the saved row without a duplicate. Client-only rows show only on the live tip, not a historical leaf.
- A confirmed prompt gets its `entryId`; the client row merges into the server list.

## Cost with 2000 prompts and while streaming
- Server: history index cached/incremental (only new suffix parsed); only prompt lines read; payload <= 200 chars per prompt (~0.4 MB worst case), fetched once per view, no polling.
- Client: prompt list rebuilds only when `messages`/`heldMessages`/server list identities change; streaming token frames never touch it. Search lowercases previews lazily (per-item memo) and filters 2000 x 200 chars in one pass per keystroke. Rail draws <= 20 buttons. Panel mounts only while open and renders a windowed slice, so 2000 rows never enter the DOM. Scroll tracking is rAF + 120 ms idle over rendered rows only, with binary search; row times format on render, no timers.

## Tests
- `lib/prompt-timeline.test.mjs`: own-prompt rule (origin kinds, branchSummary, agent attribution, usage reset excluded; steering and image-only kept), preview cap/normalization, filter + highlight offsets, sampling (keeps first/last/active/pending), active lookup by messageIndex, merge/dedupe, time formatting.
- `lib/session-reader` prompts test: all own prompts oldest-first incl. pre-compaction; excludes origin/branchSummary/agent/usage-reset; `leafId` branch; append refresh; too-large 413.
- `lib/hosts/session-ops`/route test: `readContext` prompts mode; old-daemon `{ context }` fallback maps messages; `prompts=1` conflicts 400; hub `validResult` accepts/rejects the shape.
- `components/PromptTimeline.test.mjs` (jsdom, `tests/setup-dom.mjs`): rail samples > max prompts and shows count; panel filter, highlight, "No prompts match"; keyboard Up/Down/Enter/Escape (clear + close); click emits jump; earlier-history row requests full-history load; touch button >= 40 px opens the same panel; held prompt appears then dedupes on confirm; 2000 prompts mount only windowed rows. Remove `ChatMinimap.test.mjs` with the old component.

## Files
- New: `lib/prompt-timeline.ts`, `components/PromptTimeline.tsx`, tests, this spec.
- Change: `lib/session-reader.ts` (getSessionPrompts via history index), `lib/hosts/session-ops.ts` (ContextReadOptions.prompts + readContext branch), `lib/hosts/hub.ts` (readContext prompts shape in validResult), `app/api/sessions/[id]/context/route.ts` (prompts=1, param checks, legacy mapping), `hooks/useAgentSession.ts` (return viewLeafId; reuse togglePreCompactionHistory), `components/ChatWindow.tsx` (render PromptTimeline; pending jump/reveal/hold; active tracking), `components/MessageView.tsx` (`data-held-id`; share usage-reset constant), `lib/types.ts` (UserMessage `attribution`, `steering`), `app/globals.css` (jump ring if not inline), five `lib/i18n/locales/*.json`, `AGENTS.md` file map; remove `components/ChatMinimap.tsx` and `components/ChatMinimap.test.mjs`.

## Decisions (orchestrator, 2027-01-01; they win over the text above)
1. Viewed branch only. 2. Earlier-history prompts are listed; a pick loads the earlier history and then jumps. 3. Expanded slash commands show the saved text. 4. `<file ...>` briefs stay listed; a user text that starts with `<task-notification`, `<system-reminder` or `<system-notice` is not an own prompt.
5. Desktop, like Orca: resting 350 ms on the rail opens the panel beside it, scrolled to the hovered prompt, which is highlighted; moving along the rail moves the highlight; leaving rail and panel closes it, unless the search field has focus or text. A click on a bar jumps at once. No separate handle button and no old tooltip. Bar length and colour mean state only (unlit short and dim, current long and bright), never text length.
6. Times absolute (HH:MM today, else the date with the time in `title`).
7. Touch: no bars. A small count handle at the right edge, vertically centred (about 28 px wide to the eye, tap area at least 44 x 44), fades in while the reader scrolls the chat and out 2.5 s after the last scroll; it stays while the panel is open. Nothing moves. The panel opens as an overlay, the search field is not focused by itself (no keyboard jump).
8. The panel's header: the count ("27 prompts", "3 of 27" while searching), the search field, previous/next buttons.

### Contract between the two slices
```ts
// lib/prompt-timeline.ts
export interface TimelinePrompt {
  /** entryId, else the client message id. Stable from queued to saved where the ids allow it. */
  key: string;
  text: string;            // promptPreview, at most 200 characters; "" for a message with only images
  at: number | null;       // ms
  images: boolean;
  queued: boolean;         // held, not in the chat yet
  /** In the chat the page holds; false: earlier history, loaded by the pick. */
  loaded: boolean;
}
// components/PromptTimeline.tsx
export interface PromptTimelineProps {
  prompts: readonly TimelinePrompt[];   // oldest first; [] renders nothing
  activeKey: string | null;
  pendingKey: string | null;            // a jump on its way: its bar and row pulse
  touch: boolean;
  /** Ref of the chat scroller: the touch handle shows while it scrolls. */
  scroller: RefObject<HTMLElement | null>;
  onPick(prompt: TimelinePrompt): void;
}
```
