"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { matchMobileViewport } from "./useIsMobile";

// How much shorter the visible area must be before we call it a keyboard.
const KEYBOARD_INSET = 120;
// Some mobile browsers open the keyboard without resizing anything we can
// observe; a slow re-check costs nothing while a text field has focus.
const KEYBOARD_POLL_MS = 400;
// A touch phone-width window this short has no room for the cards beside a
// composer even without a keyboard, and no phone held upright is this short
// until one is up: a focused field there counts as typing, whether or not the
// viewport was seen shrinking (the page can load already short, or the browser
// can resize before the first focus).
const SHORT_VISIBLE_HEIGHT = 440;
// Tallest / shortest the composer textarea may grow while the keyboard is up (CSS px).
const COMPOSER_TEXTAREA_MAX = 200;
const COMPOSER_TEXTAREA_MIN = 72;
// Inline custom property on <html>, set only while the keyboard is open on a
// phone-width viewport; the composer textarea reads it as its max-height.
export const COMPOSER_TEXTAREA_MAX_VAR = "--composer-textarea-max";
// The textarea's cap while the keyboard is down: 200 px, but in a short window
// never so tall that the transcript floor (30dvh) pushes the toolbar off the
// screen: 70dvh less the top bar (43 px) and the composer's own chrome with a
// status bar (95 + 31 px).
export const COMPOSER_TEXTAREA_MAX_DEFAULT = "min(200px, max(72px, calc(70dvh - 170px)))";
// What the textarea cap is carved from (CSS px), measured in Chromium at 360 px
// wide: the mobile top bar, the transcript kept readable, and the composer's
// own chrome with the keyboard up (75 px of compact padding, toolbar row and
// borders, plus the 31 px one-line live status bar above it while a run goes).
const CAP_TOP_BAR = 43;
const CAP_TRANSCRIPT = 150;
const CAP_COMPOSER_CHROME = 75 + 31;
// Share of the room left that the textarea may take: a margin for a second
// banner (queued messages, a retry notice) above the input.
const CAP_SHARE = 0.8;
/**
 * Tallest the composer textarea may be while the soft keyboard is up, for a
 * visible area `innerHeight` CSS px tall: what is left after the top bar, a
 * 150 px transcript and the composer's chrome, between 72 and 200 px (80 at
 * 400, 200 from 549 up).
 */
export function softKeyboardCap(innerHeight: number): number {
  if (!Number.isFinite(innerHeight)) return COMPOSER_TEXTAREA_MAX;
  const room = innerHeight - CAP_TOP_BAR - CAP_TRANSCRIPT - CAP_COMPOSER_CHROME;
  return Math.max(COMPOSER_TEXTAREA_MIN, Math.min(COMPOSER_TEXTAREA_MAX, Math.floor(room * CAP_SHARE)));
}

// Fields that raise the on-screen keyboard. Buttons, checkboxes, radios,
// sliders, file and colour pickers, select menus and read-only, disabled or
// `inputmode="none"` fields raise none, so they never count as typing.
const NO_KEYBOARD_INPUT = ":not([type=radio]):not([type=checkbox]):not([type=range]):not([type=file]):not([type=color]):not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]):not([type=image])";
const NO_KEYBOARD_FIELD = ':not([readonly]):not([disabled]):not([inputmode="none"])';
const KEYBOARD_ENTRY = `textarea${NO_KEYBOARD_FIELD}, input${NO_KEYBOARD_INPUT}${NO_KEYBOARD_FIELD}`;

/** The primary pointer is a finger: `(pointer: fine)` is the repo's test for a
 * mouse/trackpad, the same one `lib/composer-prefs.ts` uses for word
 * completion, so an unanswerable media query never counts as touch. */
export function touchPointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return !window.matchMedia("(pointer: fine)").matches;
}

/** Whether focusing `target` raises the on-screen keyboard. */
export function isKeyboardEntry(target: EventTarget | null): target is Element {
  return target instanceof Element && target.matches(KEYBOARD_ENTRY);
}

interface SoftKeyboardState { open: boolean; enabled: boolean }

const CLOSED: SoftKeyboardState = { open: false, enabled: false };
let state = CLOSED;
const listeners = new Set<() => void>();
const collapseListeners = new Set<() => void>();
// Tracking runs while anything subscribes, to the state or to a collapse.
let retained = 0;

function readState(): SoftKeyboardState {
  return state;
}

function getServerState(): SoftKeyboardState {
  return CLOSED;
}

function setState(next: SoftKeyboardState): void {
  if (next.open === state.open && next.enabled === state.enabled) return;
  state = next;
  listeners.forEach((listener) => listener());
}

/** The visible area, falling back to the layout viewport. */
function visibleHeight(): number {
  const visual = window.visualViewport?.height;
  return typeof visual === "number" && visual > 0 ? visual : window.innerHeight;
}

// Viewport tracking, live while at least one subscriber exists.
let tracker: {
  /** `innerWidth` the heights below were taken at. */
  width: number;
  /** Tallest visible area seen at this width. */
  fullHeight: number;
  /** Lowest visible height while the keyboard is up; null while it is down. */
  keyboardLow: number | null;
  /** `pointerType` of the latest press anywhere: a hybrid laptop's primary
   * pointer is fine, yet a touch tap there still raises a soft keyboard. */
  lastPointer: string | null;
  /** The keyboard-raising field that has focus, read from the focus events
   * themselves: `focusout` names where focus moves, so moving straight to
   * another field never reads as a blur. */
  entry: Element | null;
} | null = null;
let poll: ReturnType<typeof setInterval> | null = null;
let composerCapSet = false;

function syncComposerCap(open: boolean): void {
  const root = document.documentElement;
  if (open && matchMobileViewport()) {
    const cap = `${softKeyboardCap(visibleHeight())}px`;
    if (composerCapSet && root.style.getPropertyValue(COMPOSER_TEXTAREA_MAX_VAR) === cap) return;
    root.style.setProperty(COMPOSER_TEXTAREA_MAX_VAR, cap);
    composerCapSet = true;
  } else if (composerCapSet) {
    root.style.removeProperty(COMPOSER_TEXTAREA_MAX_VAR);
    composerCapSet = false;
  }
}

function setPoll(enabled: boolean): void {
  if (enabled) {
    if (poll === null) poll = setInterval(update, KEYBOARD_POLL_MS);
  } else if (poll !== null) {
    clearInterval(poll);
    poll = null;
  }
}

function update(): void {
  if (!tracker) return;
  const height = visibleHeight();
  const touch = tracker.lastPointer ? tracker.lastPointer !== "mouse" : touchPointer();
  if (window.innerWidth !== tracker.width) {
    // Rotation or a resized window: the old heights mean nothing at the
    // new size. An open keyboard stays open; its collapse is still a rise.
    tracker.width = window.innerWidth;
    tracker.fullHeight = height;
    if (tracker.keyboardLow !== null) tracker.keyboardLow = height;
  }
  tracker.fullHeight = Math.max(tracker.fullHeight, height);
  let collapsed = false;
  if (!touch) {
    // No soft keyboard: a window or docked dev tools resizing is not one.
    tracker.keyboardLow = null;
  } else if (tracker.keyboardLow === null) {
    if (height < tracker.fullHeight - KEYBOARD_INSET) tracker.keyboardLow = height;
  } else if (height > tracker.keyboardLow + KEYBOARD_INSET) {
    tracker.keyboardLow = null;
    collapsed = true;
  } else {
    tracker.keyboardLow = Math.min(tracker.keyboardLow, height);
  }
  // A keyboard over the page (no layout resize) shows on any device.
  const overlaid = height < window.innerHeight - KEYBOARD_INSET;
  const enabled = touch || overlaid;
  // A focused field alone is not a keyboard: a hardware keyboard raises none,
  // so the visible area must actually have shrunk (or still be shrunk), or be
  // too short for anything but a keyboard-up phone.
  const open = tracker.entry !== null
    && (tracker.keyboardLow !== null || overlaid || (touch && height < SHORT_VISIBLE_HEIGHT));
  syncComposerCap(open);
  // Re-check slowly only while a field has focus and a soft keyboard is possible.
  setPoll(enabled && tracker.entry !== null);
  setState({ open, enabled });
  // After the state is out: a listener may release focus, which re-enters update.
  if (collapsed) collapseListeners.forEach((listener) => listener());
}

function onPointerDown(event: PointerEvent): void {
  if (tracker) tracker.lastPointer = event.pointerType;
}

function onFocusIn(event: FocusEvent): void {
  if (tracker) tracker.entry = isKeyboardEntry(event.target) ? event.target : null;
  update();
}

function onFocusOut(event: FocusEvent): void {
  if (tracker) tracker.entry = isKeyboardEntry(event.relatedTarget) ? event.relatedTarget : null;
  update();
}

function start(): void {
  const height = visibleHeight();
  const active = document.activeElement;
  tracker = {
    width: window.innerWidth,
    fullHeight: Math.max(height, window.innerHeight),
    keyboardLow: null,
    lastPointer: null,
    entry: active && isKeyboardEntry(active) ? active : null,
  };
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("focusin", onFocusIn);
  document.addEventListener("focusout", onFocusOut);
  window.addEventListener("resize", update);
  window.visualViewport?.addEventListener("resize", update);
  update();
}

function stop(): void {
  document.removeEventListener("pointerdown", onPointerDown, true);
  document.removeEventListener("focusin", onFocusIn);
  document.removeEventListener("focusout", onFocusOut);
  window.removeEventListener("resize", update);
  window.visualViewport?.removeEventListener("resize", update);
  setPoll(false);
  syncComposerCap(false);
  tracker = null;
  state = CLOSED;
}

/** Whether the on-screen keyboard is up for the focused field right now. */
export function readSoftKeyboardOpen(): boolean {
  return state.open;
}

function retain(): void {
  if (retained++ === 0) start();
}

function release(): void {
  if (--retained === 0) stop();
}

function subscribeTo(set: Set<() => void>, fn: () => void): () => void {
  if (set.has(fn)) return () => {};
  set.add(fn);
  retain();
  return () => {
    if (set.delete(fn)) release();
  };
}

/** Calls `fn` whenever the keyboard state changes; tracking runs while at
 * least one subscriber exists. Returns the unsubscribe function. */
export function subscribeSoftKeyboardOpen(fn: () => void): () => void {
  return subscribeTo(listeners, fn);
}

/** Calls `fn` each time the keyboard is seen collapsing on a touch device
 * (the visible area grew by the keyboard's height). Returns the unsubscribe function. */
export function subscribeSoftKeyboardCollapse(fn: () => void): () => void {
  return subscribeTo(collapseListeners, fn);
}

/**
 * Whether the on-screen keyboard is open, shared by every piece of the
 * layout that gives the transcript room while the user types.
 *
 * Browsers cannot report the keyboard itself, so `open` needs a text field
 * that raises one to have focus plus evidence of a soft keyboard: the visible
 * area has dropped well below the tallest seen at this width, or
 * `visualViewport` sits well below the layout viewport (a keyboard overlaid on
 * the page), or a touch device's visible area is so short (under 440 px) that
 * only a keyboard explains it. A hardware keyboard resizes nothing and never
 * reads as open; a desktop (fine pointer, mouse, no overlay) never reports
 * open either. `enabled` says a soft keyboard is possible on this page right
 * now (touch input or an overlaid viewport), whatever has focus: it is the
 * optimistic signal for a panel that must not wait for a measured resize.
 *
 * `open` flips to false when the keyboard collapses even though the field
 * stays focused. The hook never touches focus; see `useSoftKeyboardCollapse`.
 */
export function useSoftKeyboardOpen(): { open: boolean; enabled: boolean } {
  return useSyncExternalStore(subscribeSoftKeyboardOpen, readState, getServerState);
}

/**
 * Runs `onCollapse` each time the soft keyboard is seen collapsing while
 * `active`. Collapsing it (back button, swipe) keeps the text field focused,
 * and the next tap anywhere would raise the keyboard again for a moment, so a
 * panel that is done typing uses this to release its own field. Only the
 * caller decides what to blur: the shared tracker never takes focus.
 */
export function useSoftKeyboardCollapse(onCollapse: () => void, active = true): void {
  const latest = useRef(onCollapse);
  useEffect(() => { latest.current = onCollapse; });
  useEffect(() => (active ? subscribeSoftKeyboardCollapse(() => latest.current()) : undefined), [active]);
}
