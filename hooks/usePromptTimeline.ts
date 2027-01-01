"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { AgentMessage } from "@/lib/types";
import type { PromptCandidate, SessionPromptRow, TimelinePrompt } from "@/lib/prompt-timeline";
import { activePromptKey, loadedPromptIndex, mergeTimelinePrompts } from "@/lib/prompt-timeline";
import { isRecord } from "@/lib/type-guards";
import { AT_BOTTOM_PX } from "@/lib/chat-lazy-load";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { HeldMessage } from "@/hooks/useAgentSession-queue";

/** Idle time after the last scroll event before the current prompt is read. */
const PROMPT_RAIL_IDLE_MS = 120;
/** The picked row is aligned this far below the scroller's top edge. */
const PROMPT_JUMP_OFFSET_PX = 16;
/** The row crossing this line below the scroller's top edge is the one being read: a picked row sits just above it. */
const PROMPT_FOLD_OFFSET_PX = PROMPT_JUMP_OFFSET_PX + 8;
/** How long after a jump its row is aligned once more: rows above it get their real height only when drawn. */
const PROMPT_SETTLE_MS = 250;
const COARSE_POINTER_QUERY = "(pointer: coarse)";
const SCROLL_KEYS: Record<string, true> = { ArrowUp: true, ArrowDown: true, PageUp: true, PageDown: true, Home: true, End: true, " ": true };

interface PendingJump {
  id: number;
  key: string;
  /** The loaded prompt's message index; null while an earlier-history prompt waits for its entry id to load. */
  messageIndex: number | null;
  waitingHistory: boolean;
  retried: boolean;
}

function subscribeCoarsePointer(callback: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(COARSE_POINTER_QUERY);
  query.addEventListener("change", callback);
  return () => query.removeEventListener("change", callback);
}

function coarsePointerSnapshot(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(COARSE_POINTER_QUERY).matches;
}

function parsePromptRows(value: unknown): SessionPromptRow[] {
  if (!isRecord(value) || !Array.isArray(value.prompts)) return [];
  const rows: SessionPromptRow[] = [];
  for (const row of value.prompts) {
    if (!isRecord(row) || typeof row.entryId !== "string" || row.entryId.length === 0 || typeof row.preview !== "string") continue;
    rows.push({
      entryId: row.entryId,
      timestamp: typeof row.timestamp === "number" && Number.isFinite(row.timestamp) ? row.timestamp : null,
      preview: row.preview,
      hasImages: row.hasImages === true,
    });
  }
  return rows;
}

export interface UsePromptTimelineOptions {
  sessionId: string | null;
  /** The branch view shown: `catchUp.view().leafId`; null on the live tip. */
  viewLeafId: string | null;
  messages: readonly AgentMessage[];
  entryIds: readonly string[];
  heldMessages: readonly HeldMessage[];
  hasCompaction: boolean;
  showPreCompactionHistory: boolean;
  historyState: "loading" | "failed" | null;
  /** The first server answer is still in flight; the screen shows the browser's cached copy. */
  awaitingSessionLoad: boolean;
  /** The server's live session state is known (the screen is not showing a cached or stale copy). */
  sessionLive: boolean;
  /** The chat scroller is mounted (not loading and not the empty new-chat screen). */
  ready: boolean;
  /** A subagent's transcript is on screen: no prompt timeline. */
  subagentView: boolean;
  scroller: RefObject<HTMLDivElement | null>;
  revealMessage: (messageIndex: number) => boolean;
  holdScroll: () => void;
  /** Load the full history (pre-compaction) so an earlier-history prompt becomes loaded; false when it cannot start. */
  loadEarlierHistory: () => boolean;
  reducedMotion: boolean;
}

export interface PromptTimelineState {
  prompts: TimelinePrompt[];
  activeKey: string | null;
  pendingKey: string | null;
  touch: boolean;
  onPick: (prompt: TimelinePrompt) => void;
}

/**
 * The prompt timeline's client state: fetches the viewed branch's full own-prompt list from the
 * existing context route (`?prompts=1`), merges it with the loaded messages and held outbox
 * messages, tracks the current prompt while scrolling, and jumps on a pick (loading earlier
 * history first when needed). Rebuilds only when its sources change, never on streaming tokens.
 */
export function usePromptTimeline({
  sessionId,
  viewLeafId,
  messages,
  entryIds,
  heldMessages,
  hasCompaction,
  showPreCompactionHistory,
  historyState,
  awaitingSessionLoad,
  sessionLive,
  ready,
  subagentView,
  scroller,
  revealMessage,
  holdScroll,
  loadEarlierHistory,
  reducedMotion,
}: UsePromptTimelineOptions): PromptTimelineState {
  const mobile = useIsMobile();
  const coarse = useSyncExternalStore(subscribeCoarsePointer, coarsePointerSnapshot, () => false);
  const touch = mobile || coarse;

  const sessionKey = sessionId ? `${sessionId}\u0000${viewLeafId ?? ""}` : "";
  const [fetched, setFetched] = useState<{ key: string; rows: SessionPromptRow[] }>({ key: "", rows: [] });
  const [reloadVersion, setReloadVersion] = useState(0);
  const previousEntriesRef = useRef<readonly string[]>([]);
  const previousKeyRef = useRef("");
  const failedKeyRef = useRef<string | null>(null);
  const wasLiveRef = useRef(sessionLive);

  // A branch switch, history edit/rewind or view toggle replaces the loaded entry list: refetch the
  // server rows. A pure append (new messages during a run) needs no request; the new prompts merge
  // from the loaded messages. After a failed request, the next change retries it.
  useEffect(() => {
    const previous = previousEntriesRef.current;
    const previousKey = previousKeyRef.current;
    previousEntriesRef.current = entryIds;
    previousKeyRef.current = sessionKey;
    if (!sessionId || previousKey !== sessionKey) return;
    const pureAppend = previous.length <= entryIds.length && previous.every((id, index) => id === entryIds[index]);
    if (!pureAppend || failedKeyRef.current === sessionKey) setReloadVersion((version) => version + 1);
  }, [entryIds, sessionId, sessionKey]);

  // Coming back to the live session (a cached view's first server answer, or a stale retry) is another
  // chance for a view whose prompt request failed.
  useEffect(() => {
    const wasLive = wasLiveRef.current;
    wasLiveRef.current = sessionLive;
    if (sessionLive && !wasLive && failedKeyRef.current === sessionKey) {
      failedKeyRef.current = null;
      setReloadVersion((version) => version + 1);
    }
  }, [sessionLive, sessionKey]);

  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    const requestKey = sessionKey;
    if (failedKeyRef.current === requestKey) failedKeyRef.current = null;
    const leaf = viewLeafId ? `&leafId=${encodeURIComponent(viewLeafId)}` : "";
    fetch(`/api/sessions/${encodeURIComponent(sessionId)}/context?prompts=1${leaf}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return parsePromptRows(await response.json());
      })
      .then((rows) => {
        if (controller.signal.aborted) return;
        if (failedKeyRef.current === requestKey) failedKeyRef.current = null;
        setFetched({ key: requestKey, rows });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        // Unavailable (old daemon without the option, unsaved session, offline): keep good rows of
        // this view and retry on the next view change or when the session is live again.
        failedKeyRef.current = requestKey;
        setFetched((current) => current.key === requestKey ? current : { key: requestKey, rows: [] });
      });
    return () => controller.abort();
  }, [sessionId, viewLeafId, sessionKey, reloadVersion]);

  const prompts = useMemo(() => {
    if (subagentView) return [];
    return mergeTimelinePrompts({
      sessionRows: sessionId && fetched.key === sessionKey ? fetched.rows : [],
      messages: messages as readonly PromptCandidate[],
      entryIds,
      // Queued outbox entries belong to the live conversation, not a historical branch view.
      held: viewLeafId === null ? heldMessages : [],
      hasCompaction,
      showPreCompactionHistory,
    });
  }, [sessionId, subagentView, fetched, sessionKey, messages, entryIds, heldMessages, viewLeafId, hasCompaction, showPreCompactionHistory]);

  const indexByKey = useMemo(() => loadedPromptIndex(prompts), [prompts]);

  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingJump | null>(null);

  const promptsRef = useRef(prompts);
  promptsRef.current = prompts;
  const indexByKeyRef = useRef(indexByKey);
  indexByKeyRef.current = indexByKey;
  const pendingRef = useRef<PendingJump | null>(pending);
  pendingRef.current = pending;
  const historyStateRef = useRef(historyState);
  historyStateRef.current = historyState;
  const holdRef = useRef(holdScroll);
  holdRef.current = holdScroll;
  const loadEarlierRef = useRef(loadEarlierHistory);
  loadEarlierRef.current = loadEarlierHistory;
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;

  const requestRef = useRef(0);
  const scrolledRef = useRef(0);
  const idleTimerRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const lockTimerRef = useRef<number | null>(null);
  const activeLockRef = useRef<{ key: string; until: number } | null>(null);

  const readActive = useCallback(() => {
    const element = scroller.current;
    if (!element || pendingRef.current) return;
    const lock = activeLockRef.current;
    if (lock) {
      if (Date.now() < lock.until) return;
      activeLockRef.current = null;
    }
    const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight <= AT_BOTTOM_PX;
    let messageIndex: number | null = null;
    if (!atBottom) {
      const fold = element.getBoundingClientRect().top + PROMPT_FOLD_OFFSET_PX;
      const rows = element.querySelectorAll<HTMLElement>("[data-message-index]");
      // The last row that starts above the fold; the first row when all start below it.
      let low = 0;
      let high = rows.length - 1;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (rows[middle].getBoundingClientRect().top <= fold) low = middle;
        else high = middle - 1;
      }
      const attr = rows[low]?.dataset.messageIndex;
      if (attr !== undefined && /^\d+$/.test(attr)) messageIndex = Number(attr);
    }
    const next = activePromptKey(promptsRef.current, indexByKeyRef.current, messageIndex, atBottom);
    setActiveKey((current) => (current === next ? current : next));
  }, [scroller]);

  const scheduleRead = useCallback(() => {
    window.clearTimeout(idleTimerRef.current ?? undefined);
    idleTimerRef.current = window.setTimeout(() => {
      idleTimerRef.current = null;
      readActive();
    }, PROMPT_RAIL_IDLE_MS);
  }, [readActive]);

  const lockActive = useCallback((key: string, ms: number) => {
    activeLockRef.current = { key, until: Date.now() + ms };
    window.clearTimeout(lockTimerRef.current ?? undefined);
    lockTimerRef.current = window.setTimeout(() => {
      lockTimerRef.current = null;
      if (activeLockRef.current?.key === key) activeLockRef.current = null;
      scheduleRead();
    }, ms + 20);
  }, [scheduleRead]);

  const cancelPending = useCallback(() => {
    window.clearTimeout(settleTimerRef.current ?? undefined);
    settleTimerRef.current = null;
    if (pendingRef.current !== null) {
      pendingRef.current = null;
      setPending(null);
    }
    window.clearTimeout(lockTimerRef.current ?? undefined);
    lockTimerRef.current = null;
    activeLockRef.current = null;
    scheduleRead();
  }, [scheduleRead]);

  const onPick = useCallback((prompt: TimelinePrompt) => {
    const element = scroller.current;
    if (!element) return;
    if (!prompt.queued && !prompt.loaded) {
      if (historyStateRef.current === "loading" || !loadEarlierRef.current()) return;
      const id = ++requestRef.current;
      scrolledRef.current = 0;
      const next: PendingJump = { id, key: prompt.key, messageIndex: null, waitingHistory: true, retried: false };
      pendingRef.current = next;
      setPending(next);
      setActiveKey(prompt.key);
      window.clearTimeout(lockTimerRef.current ?? undefined);
      lockTimerRef.current = null;
      activeLockRef.current = { key: prompt.key, until: Date.now() + 30_000 };
      return;
    }
    if (prompt.queued) {
      holdRef.current();
      let target: HTMLElement | null = null;
      for (const candidate of element.querySelectorAll<HTMLElement>("[data-held-id]")) {
        if (candidate.dataset.heldId === prompt.key) {
          target = candidate;
          break;
        }
      }
      if (target !== null) {
        const containerRect = element.getBoundingClientRect();
        const rect = target.getBoundingClientRect();
        const centred = element.scrollTop + (rect.top - containerRect.top) - Math.max(0, (containerRect.height - rect.height) / 2);
        element.scrollTo({ top: Math.max(0, centred), behavior: reducedMotionRef.current ? "auto" : "smooth" });
      } else {
        element.scrollTo({ top: element.scrollHeight, behavior: reducedMotionRef.current ? "auto" : "smooth" });
      }
      setActiveKey(prompt.key);
      lockActive(prompt.key, 500);
      return;
    }
    const id = ++requestRef.current;
    scrolledRef.current = 0;
    const next: PendingJump = { id, key: prompt.key, messageIndex: prompt.messageIndex, waitingHistory: false, retried: false };
    pendingRef.current = next;
    setPending(next);
    setActiveKey(prompt.key);
    window.clearTimeout(lockTimerRef.current ?? undefined);
    lockTimerRef.current = null;
    activeLockRef.current = { key: prompt.key, until: Date.now() + 30_000 };
  }, [lockActive, scroller]);

  // Complete a pending jump once its message is in the chat and rendered (revealMessage widens the
  // lazy window and opens folds; false while that is pending, so this re-runs when it changes).
  useEffect(() => {
    if (!pending) return;
    // The list may have moved since the pick; a prompt saved meanwhile has a new key and keeps its place.
    const prompt = prompts.find((candidate) => candidate.key === pending.key);
    const index = !prompt ? pending.messageIndex : prompt.loaded && !prompt.queued ? prompt.messageIndex : null;
    if (index === null) {
      if (pending.waitingHistory) {
        if (historyState === "failed") {
          cancelPending();
          return;
        }
        if (historyState === "loading") return;
        if (showPreCompactionHistory) {
          cancelPending();
          return;
        }
        // A cached view answers display-only: wait for the first server answer, then try once more.
        if (awaitingSessionLoad) return;
        if (!pending.retried && loadEarlierRef.current()) {
          const next = { ...pending, retried: true };
          pendingRef.current = next;
          setPending(next);
          return;
        }
      }
      cancelPending();
      return;
    }
    if (scrolledRef.current === pending.id) return;
    if (!revealMessage(index)) return;
    scrolledRef.current = pending.id;
    holdRef.current();
    // Instant: a smooth scroll would race the lazy-load sentinel the reveal just put on screen.
    const align = () => {
      const element = scroller.current;
      const row = element?.querySelector<HTMLElement>(`[data-message-index="${index}"]`);
      if (!element || !row) return null;
      const offset = row.getBoundingClientRect().top - element.getBoundingClientRect().top - PROMPT_JUMP_OFFSET_PX;
      if (Math.abs(offset) > 1) element.scrollTo({ top: Math.max(0, element.scrollTop + offset), behavior: "instant" });
      return row;
    };
    const row = align();
    if (row && typeof row.animate === "function") {
      const ring = { outline: "2px solid var(--accent)", outlineOffset: "-2px" };
      row.animate([ring, { ...ring, offset: 0.4 }, { ...ring, outlineColor: "transparent" }], {
        duration: 1500,
        easing: reducedMotionRef.current ? "step-end" : "linear",
      });
    }
    window.clearTimeout(settleTimerRef.current ?? undefined);
    settleTimerRef.current = window.setTimeout(() => {
      settleTimerRef.current = null;
      if (pendingRef.current?.id !== pending.id) return;
      align();
      pendingRef.current = null;
      setPending(null);
      lockActive(pending.key, 400);
    }, PROMPT_SETTLE_MS);
  }, [pending, prompts, revealMessage, historyState, showPreCompactionHistory, awaitingSessionLoad, lockActive, cancelPending, scroller]);

  // Track the current prompt while scrolling, and cancel a jump the reader interrupts.
  useEffect(() => {
    if (!ready) return;
    const element = scroller.current;
    if (!element) return;
    readActive();
    const onScroll = () => {
      if (pendingRef.current) return;
      scheduleRead();
    };
    const onInput = (event: Event) => {
      if (event.type === "keydown" && !(event instanceof KeyboardEvent && Object.hasOwn(SCROLL_KEYS, event.key))) return;
      cancelPending();
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    element.addEventListener("wheel", onInput, { passive: true });
    element.addEventListener("touchstart", onInput, { passive: true });
    element.addEventListener("pointerdown", onInput, { passive: true });
    element.addEventListener("keydown", onInput);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => scheduleRead()) : null;
    observer?.observe(element);
    return () => {
      element.removeEventListener("scroll", onScroll);
      element.removeEventListener("wheel", onInput);
      element.removeEventListener("touchstart", onInput);
      element.removeEventListener("pointerdown", onInput);
      element.removeEventListener("keydown", onInput);
      observer?.disconnect();
      window.clearTimeout(idleTimerRef.current ?? undefined);
      idleTimerRef.current = null;
    };
  }, [ready, scroller, sessionId, readActive, scheduleRead, cancelPending]);

  // Prompt list changes (new prompt saved, earlier history loaded): recompute the current prompt.
  useEffect(() => {
    if (!ready || pendingRef.current) return;
    readActive();
  }, [prompts, ready, readActive]);

  // Session or branch switch: drop the previous view's jump and highlight.
  useEffect(() => {
    pendingRef.current = null;
    setPending(null);
    setActiveKey(null);
    activeLockRef.current = null;
    window.clearTimeout(settleTimerRef.current ?? undefined);
    settleTimerRef.current = null;
    window.clearTimeout(lockTimerRef.current ?? undefined);
    lockTimerRef.current = null;
  }, [sessionKey]);

  useEffect(() => () => {
    window.clearTimeout(idleTimerRef.current ?? undefined);
    window.clearTimeout(settleTimerRef.current ?? undefined);
    window.clearTimeout(lockTimerRef.current ?? undefined);
  }, []);

  return {
    prompts,
    activeKey,
    pendingKey: pending?.key ?? null,
    touch,
    onPick,
  };
}
