"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { distanceFromBottom, followAfterResize, followAfterScroll, type FollowState } from "@/lib/chat-follow";
import { AT_BOTTOM_PX } from "@/lib/chat-lazy-load";

/** How long after a wheel, touch, key or pointer a scroll still counts as the reader's. */
const USER_SCROLL_INTENT_MS = 1200;
/** Momentum keeps scrolling after the finger lifts: each of its scroll events keeps it the reader's. */
const MOMENTUM_GAP_MS = 250;
const SCROLL_KEYS: Record<string, true> = { ArrowUp: true, ArrowDown: true, PageUp: true, PageDown: true, Home: true, End: true, " ": true, Space: true, Spacebar: true };
/** Below this distance from the end the jump button stays away. */
const NEAR_BOTTOM_PX = 96;

/**
 * A disclosure about to open: the reader is in what they opened, so new output must not pull them away from it. The
 * running turn's status row is no such place: it opens what is above it, and the reader stays with the live end.
 */
const OPENS_DISCLOSURE = '[aria-expanded="false"]:not([aria-haspopup]):not([data-status-row] *), details:not([open]) > summary';

export interface FollowBottom {
  /** The chat follows new output. */
  following: boolean;
  /** At or near the end: the jump button is not needed. */
  nearBottom: boolean;
  isFollowing: () => boolean;
  /** Leave the reader where a jump put them (a search hit). */
  hold: () => void;
  /** Follow again from the end at once (a send). */
  resume: () => void;
  /** The jump button: follow again, scrolling there smoothly. */
  jump: () => void;
  /** Heights just changed: bring a follower to the end before the next paint. */
  sync: () => void;
}

function hasSelectionIn(element: HTMLElement): boolean {
  const selection = window.getSelection();
  return !!selection && !selection.isCollapsed && !!selection.anchorNode && element.contains(selection.anchorNode);
}

/**
 * The one owner of the chat's scroll following. A ResizeObserver on the scroller and its content pins the end before
 * each paint while following; only the reader's own scrolling or opening a disclosure stops it, and a selection
 * pauses it. Whoever ends up at the end again is followed again.
 */
export function useFollowBottom(scrollRef: RefObject<HTMLDivElement | null>, resetKey: string | null): FollowBottom {
  const stateRef = useRef<FollowState>({ following: true, top: 0 });
  const intentUntilRef = useRef(0);
  /** How far the chat could scroll when its heights were last read. */
  const rangeRef = useRef(0);
  const [view, setView] = useState({ following: true, nearBottom: true });

  const publish = useCallback(() => {
    const element = scrollRef.current;
    const { following } = stateRef.current;
    const nearBottom = following || !element || distanceFromBottom(element) <= NEAR_BOTTOM_PX;
    // Scroll anchoring keeps a reader in place as content changes above them; following sets the position itself.
    if (element) element.style.overflowAnchor = following ? "none" : "";
    setView((previous) => previous.following === following && previous.nearBottom === nearBottom ? previous : { following, nearBottom });
  }, [scrollRef]);

  const readScroll = useCallback((element: HTMLElement) => {
    const byReader = Date.now() <= intentUntilRef.current;
    stateRef.current = followAfterScroll(stateRef.current, element, byReader);
    return byReader;
  }, []);

  const pin = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    // A scroll the reader made may not have fired its event yet: read it first.
    readScroll(element);
    stateRef.current = followAfterResize(stateRef.current, element, rangeRef.current);
    rangeRef.current = element.scrollHeight - element.clientHeight;
    if (stateRef.current.following && !hasSelectionIn(element)) {
      element.scrollTop = element.scrollHeight;
      stateRef.current.top = element.scrollTop;
    }
    publish();
  }, [publish, readScroll, scrollRef]);

  const attach = useCallback((element: HTMLDivElement) => {
    const markIntent = () => { intentUntilRef.current = Date.now() + USER_SCROLL_INTENT_MS; };
    const onScroll = () => {
      if (readScroll(element)) intentUntilRef.current = Math.max(intentUntilRef.current, Date.now() + MOMENTUM_GAP_MS);
      publish();
    };
    const onWheel = (event: WheelEvent) => {
      markIntent();
      if (event.deltaY < 0) {
        // At the start, or in a chat too short to scroll, there is nothing to leave for.
        if (element.scrollTop <= 0) return;
        stateRef.current.following = false;
        publish();
      } else if (event.deltaY > 0 && !stateRef.current.following && distanceFromBottom(element) <= AT_BOTTOM_PX) {
        // Already at the end: no scroll event will say the reader came back.
        stateRef.current.following = true;
        pin();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!SCROLL_KEYS[event.key]) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable='true']")) return;
      markIntent();
    };
    const onClick = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest(OPENS_DISCLOSURE)) return;
      stateRef.current.following = false;
      publish();
    };
    // Following resumes once a selection is gone: catch up with what arrived meanwhile.
    const onSelectionChange = () => {
      if (stateRef.current.following && distanceFromBottom(element) > 1) pin();
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    element.addEventListener("wheel", onWheel, { passive: true });
    element.addEventListener("touchstart", markIntent, { passive: true });
    element.addEventListener("touchmove", markIntent, { passive: true });
    element.addEventListener("click", onClick);
    // Scrollbar drags, prompt rail clicks and keys can come from outside the scroller.
    window.addEventListener("pointerdown", markIntent, { passive: true });
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("selectionchange", onSelectionChange);
    // Runs after layout and before paint: a change in the content's or the scroller's height never shows unpinned.
    const observer = new ResizeObserver(pin);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    pin();
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", onScroll);
      element.removeEventListener("wheel", onWheel);
      element.removeEventListener("touchstart", markIntent);
      element.removeEventListener("touchmove", markIntent);
      element.removeEventListener("click", onClick);
      window.removeEventListener("pointerdown", markIntent);
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [pin, publish, readScroll]);

  // Not every navigation remounts the chat: another session starts at its end again.
  const attachedRef = useRef<HTMLDivElement | null>(null);
  const detachRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    stateRef.current = { following: true, top: 0 };
    intentUntilRef.current = 0;
    rangeRef.current = 0;
    pin();
  }, [resetKey, pin]);
  // The scroller mounts after loading, or with the first message of a new chat.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === attachedRef.current) return;
    detachRef.current?.();
    attachedRef.current = element;
    detachRef.current = element ? attach(element) : null;
  });
  useLayoutEffect(() => () => {
    detachRef.current?.();
    detachRef.current = null;
    attachedRef.current = null;
  }, []);

  const isFollowing = useCallback(() => stateRef.current.following, []);
  const hold = useCallback(() => {
    stateRef.current.following = false;
    publish();
  }, [publish]);
  const resume = useCallback(() => {
    stateRef.current.following = true;
    // The send's own click must not read as scrolling away.
    intentUntilRef.current = 0;
    pin();
  }, [pin]);
  const jump = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    stateRef.current.following = true;
    intentUntilRef.current = 0;
    publish();
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollTo({ top: element.scrollHeight, behavior: reduceMotion ? "auto" : "smooth" });
  }, [publish, scrollRef]);

  return useMemo(() => ({ ...view, isFollowing, hold, resume, jump, sync: pin }), [view, isFollowing, hold, resume, jump, pin]);
}
