"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { SessionInfo } from "@/lib/types";
import { useSessionList } from "@/hooks/useSessionList";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useSoftKeyboardOpen } from "@/hooks/useSoftKeyboardOpen";
import { isPhoneScreen, usePhoneTabsMode } from "@/lib/phone-tabs-pref";
import { firstMessageLabel } from "@/lib/session-title";
import { useSessionCategories } from "@/hooks/useSessionCategories";
import { sessionCategory } from "@/lib/session-categories";
import { CategoryBadge } from "./SessionCategories";

/** One open session tab: the session id plus its host (sessions on different hosts can share ids). */
export interface SessionTab {
  id: string;
  hostId?: string;
}

function tabKey(tab: SessionTab): string {
  return `${tab.hostId ?? "local"}:${tab.id}`;
}

/** Move the tab `key` before the tab `beforeKey`, or to the end when null. Unchanged when either is gone. */
export function moveSessionTab(tabs: SessionTab[], key: string, beforeKey: string | null): SessionTab[] {
  const from = tabs.findIndex((tab) => tabKey(tab) === key);
  if (from < 0 || beforeKey === key) return tabs;
  const next = tabs.toSpliced(from, 1);
  const to = beforeKey === null ? next.length : next.findIndex((tab) => tabKey(tab) === beforeKey);
  if (to < 0) return tabs;
  next.splice(to, 0, tabs[from]);
  return next.every((tab, index) => tab === tabs[index]) ? tabs : next;
}

/** Mouse or pen travel sideways that turns a press into a drag. */
const DRAG_START_PX = 5;
/** How long a finger rests on a tab before it drags; a shorter touch taps or swipes the strip. */
const LONG_PRESS_MS = 350;
/** Finger wobble allowed while waiting for the long press. */
const LONG_PRESS_SLOP_PX = 8;
/** Strip edge zone that scrolls the strip under a dragged tab, and its scroll per frame. */
const EDGE_PX = 32;
const EDGE_SCROLL_PX = 8;

interface TabDrag {
  key: string;
  /** Sideways offset of the dragged tab from its own slot. */
  dx: number;
  /** Its slot and the slot it would land in, among the tabs shown. */
  from: number;
  to: number;
  /** How far the tabs in between slide to make room. */
  step: number;
  /** The tab it would land before, or null for the end. */
  beforeKey: string | null;
}

/** Where the tab `key` lands after `travel` px. Read from the strip's layout: offsets ignore transforms. */
function dragLayout(strip: HTMLElement, key: string, travel: number): TabDrag | null {
  const tabs = Array.from(strip.children) as HTMLElement[];
  const from = tabs.findIndex((tab) => tab.dataset.tabKey === key);
  if (from < 0) return null;
  const self = tabs[from];
  const first = tabs[0];
  const last = tabs[tabs.length - 1];
  // Clamped: a tab translated past either end would widen what the strip can scroll.
  const dx = Math.min(Math.max(travel, first.offsetLeft - self.offsetLeft), last.offsetLeft + last.offsetWidth - self.offsetLeft - self.offsetWidth);
  const left = self.offsetLeft + dx;
  const middle = (tab: HTMLElement) => tab.offsetLeft + tab.offsetWidth / 2;
  // A neighbour makes room once the dragged tab's leading edge passes its middle.
  let to = from;
  if (dx > 0) while (to + 1 < tabs.length && left + self.offsetWidth > middle(tabs[to + 1])) to++;
  else while (to > 0 && left < middle(tabs[to - 1])) to--;
  const gap = tabs.length > 1 ? tabs[1].offsetLeft - first.offsetLeft - first.offsetWidth : 0;
  // The tab now at `to` follows the dragged one when it moved left; the one after it when it moved right.
  const before = tabs[to > from ? to + 1 : to];
  return { key, dx, from, to, step: self.offsetWidth + gap, beforeKey: before?.dataset.tabKey ?? null };
}

/**
 * Reordering the strip by hand. A mouse or pen drags at once; a finger first
 * rests on the tab, so a swipe still scrolls and a tap still switches.
 * Escape, pointercancel and a second finger put the old order back.
 */
function useTabDrag(onMove: (key: string, beforeKey: string | null) => void) {
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<TabDrag | null>(null);
  const gesture = useRef<{ pointerId: number; dragging: boolean; end: () => void } | null>(null);
  /** The latest press became a drag, so the click that ends it is not a click. */
  const dragged = useRef(false);

  useEffect(() => () => gesture.current?.end(), []);

  const ref = useCallback((strip: HTMLDivElement | null) => {
    if (!strip) return;
    stripRef.current = strip;
    // No native scroll or context menu under a drag. The touch listener must be
    // in place before the finger lands, or the browser will not let it cancel.
    const hold = (event: Event) => { if (gesture.current?.dragging) event.preventDefault(); };
    strip.addEventListener("touchmove", hold, { passive: false });
    strip.addEventListener("contextmenu", hold);
    return () => {
      strip.removeEventListener("touchmove", hold);
      strip.removeEventListener("contextmenu", hold);
      stripRef.current = null;
    };
  }, []);

  const onPointerDown = (event: React.PointerEvent, key: string) => {
    const current = gesture.current;
    // A second finger: the window listener below cancels the first one's gesture.
    if (current && current.pointerId !== event.pointerId) return;
    current?.end();
    dragged.current = false;
    if (event.button !== 0 || (event.target as Element).closest("[data-tab-close]")) return;

    const { pointerId, clientX: startX, clientY: startY } = event;
    const touch = event.pointerType === "touch";
    const startScroll = stripRef.current?.scrollLeft ?? 0;
    let x = startX;
    let frame = 0;
    const state = { pointerId, dragging: false, end };

    const layout = () => {
      const strip = stripRef.current;
      return strip && dragLayout(strip, key, x - startX + strip.scrollLeft - startScroll);
    };
    const follow = () => {
      const next = layout();
      if (next) setDrag(next);
      else end();
    };
    const start = () => {
      state.dragging = true;
      dragged.current = true;
      follow();
    };
    const autoScroll = () => {
      frame = 0;
      const strip = stripRef.current;
      if (!strip) return;
      const rect = strip.getBoundingClientRect();
      // Only toward where the tab is being taken: a press near an edge must not scroll away from it.
      const direction = x < startX && x < rect.left + EDGE_PX ? -1 : x > startX && x > rect.right - EDGE_PX ? 1 : 0;
      if (!direction) return;
      const before = strip.scrollLeft;
      strip.scrollLeft = before + direction * EDGE_SCROLL_PX;
      if (strip.scrollLeft === before) return;
      follow();
      if (gesture.current === state) frame = requestAnimationFrame(autoScroll);
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      // A release the page never saw (the window lost focus mid-press).
      if (e.pointerType === "mouse" && e.buttons === 0) return end();
      x = e.clientX;
      if (state.dragging) follow();
      else if (touch) {
        if (Math.hypot(x - startX, e.clientY - startY) > LONG_PRESS_SLOP_PX) end();
        return;
      } else if (Math.abs(x - startX) > DRAG_START_PX) start();
      else return;
      if (!frame && gesture.current === state) autoScroll();
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      x = e.clientX;
      const landed = state.dragging ? layout() : null;
      end();
      if (landed && landed.to !== landed.from) onMove(key, landed.beforeKey);
      // A slow tap is still a tap.
      else if (Math.abs(x - startX) <= LONG_PRESS_SLOP_PX) dragged.current = false;
    };
    const cancel = (e: PointerEvent) => { if (e.pointerId === pointerId) end(); };
    const secondPointer = (e: PointerEvent) => { if (e.pointerId !== pointerId) end(); };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !state.dragging) return;
      // Cancelling the drag is all this Escape does; it must not also stop the agent.
      e.preventDefault();
      e.stopPropagation();
      end();
    };
    const timer = touch ? window.setTimeout(start, LONG_PRESS_MS) : undefined;
    function end() {
      if (gesture.current !== state) return;
      gesture.current = null;
      window.clearTimeout(timer);
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("pointerdown", secondPointer);
      window.removeEventListener("keydown", escape, true);
      setDrag(null);
    }
    gesture.current = state;
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("pointerdown", secondPointer);
    window.addEventListener("keydown", escape, true);
  };

  const onClickCapture = (event: React.MouseEvent) => {
    // detail 0: a keyboard click, which no drag produces.
    if (!dragged.current || event.detail === 0) return;
    dragged.current = false;
    event.preventDefault();
    event.stopPropagation();
  };

  return { ref, stripRef, drag, onPointerDown, onClickCapture };
}

function sessionTitle(session: SessionInfo, untitled: string): string {
  const name = session.name?.trim();
  if (name) return name;
  const first = firstMessageLabel(session.firstMessage ?? "").trim();
  if (first && first !== "(no messages)") return first;
  return untitled;
}

/** The strip as the shell places it: always on tablets and computers; on phones as the setting says. */
export function ResponsiveSessionTabs(props: Parameters<typeof SessionTabs>[0]) {
  const phone = isPhoneScreen(useIsMobile());
  const mode = usePhoneTabsMode();
  const { open: keyboardOpen } = useSoftKeyboardOpen();
  if (phone && (mode === "off" || keyboardOpen)) return null;
  return <SessionTabs {...props} />;
}

/**
 * Tab strip above the chat for sessions opened this browser: click a tab to
 * switch to it, × to close the tab (the session itself is untouched — it
 * stays in the sidebar), drag it or press Alt+Shift+←/→ to move it. Titles, running state and input-waiting state come
 * from the session list the sidebar publishes (lib/session-list-store.ts).
 *
 * Minimal scope: switching remounts the chat (like picking a session in the
 * sidebar), so per-tab scroll position is not preserved yet.
 */
export function SessionTabs({ tabs, selectedId, onSelect, onClose, onMove }: {
  tabs: SessionTab[];
  selectedId: string | null;
  onSelect: (session: SessionInfo) => void;
  /** Close a tab; `next` is the neighbour to show when the selected tab closes, or null when none remains. */
  onClose: (tab: SessionTab, next: SessionInfo | null) => void;
  /** Move the tab `key` before `beforeKey` (null: to the end); see moveSessionTab. */
  onMove: (key: string, beforeKey: string | null) => void;
}) {
  const { t } = useI18n();
  const { sessions, runningSessionIds, runningSessions } = useSessionList();
  const runningIds = useMemo(() => new Set(runningSessionIds), [runningSessionIds]);
  const awaitingIds = useMemo(() => new Set(runningSessions.filter((entry) => entry.awaitingInput).map((entry) => entry.id)), [runningSessions]);
  const categories = useSessionCategories();
  const { ref, stripRef, drag, onPointerDown, onClickCapture } = useTabDrag(onMove);
  /** The tab a key press just moved; it keeps focus and stays in view. */
  const keyMoved = useRef<string | null>(null);
  useLayoutEffect(() => {
    const key = keyMoved.current;
    if (!key) return;
    keyMoved.current = null;
    const tab = Array.from(stripRef.current?.children ?? []).find((child) => (child as HTMLElement).dataset.tabKey === key);
    tab?.querySelector<HTMLElement>("[role=tab]")?.focus();
    tab?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [tabs, stripRef]);

  if (tabs.length === 0) return null;
  const byId = new Map(sessions.map((session) => [session.id, session]));
  // A tab whose session the list no longer knows (deleted elsewhere) drops
  // off, except the selected one, which keeps its place until navigation moves on.
  const visible = tabs.filter((tab) => byId.has(tab.id) || tab.id === selectedId);
  if (visible.length === 0) return null;

  const closeTab = (tab: SessionTab) => {
    let next: SessionInfo | null = null;
    if (tab.id === selectedId) {
      const idx = visible.findIndex((entry) => tabKey(entry) === tabKey(tab));
      const neighbour = visible[idx - 1] ?? visible[idx + 1] ?? null;
      next = neighbour ? byId.get(neighbour.id) ?? null : null;
    }
    onClose(tab, next);
  };

  const moveByKey = (event: React.KeyboardEvent, index: number) => {
    if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) return;
    const direction = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!direction) return;
    event.preventDefault();
    const neighbour = visible[index + direction];
    if (!neighbour) return;
    const before = direction < 0 ? neighbour : visible[index + 2];
    const key = tabKey(visible[index]);
    keyMoved.current = key;
    onMove(key, before ? tabKey(before) : null);
  };
  // Found in what is shown now: tabs may open or close while one is being dragged.
  const dragFrom = drag ? visible.findIndex((tab) => tabKey(tab) === drag.key) : -1;

  return (
    <div
      ref={ref}
      role="tablist"
      aria-label={t("sessionTabs.tabsLabel")}
      className="session-tab-strip"
      data-dragging={drag ? "" : undefined}
      onClickCapture={onClickCapture}
      style={{
        display: "flex", alignItems: "stretch", gap: 4,
        padding: "6px 12px 0", overflowX: "auto", flexShrink: 0,
      }}
    >
      {visible.map((tab, index) => {
        const key = tabKey(tab);
        const session = byId.get(tab.id);
        const title = session ? sessionTitle(session, t("sessionTabs.untitledSession")) : tab.id;
        const selected = tab.id === selectedId;
        const running = runningIds.has(tab.id);
        const awaitingInput = awaitingIds.has(tab.id);
        const category = sessionCategory(categories, tab.id);
        const lifted = index === dragFrom;
        let shift = 0;
        if (drag && dragFrom >= 0) {
          if (lifted) shift = drag.dx;
          else if (index > dragFrom && index <= drag.to) shift = -drag.step;
          else if (index < dragFrom && index >= drag.to) shift = drag.step;
        }
        return (
          <div
            key={key}
            className="session-tab"
            data-tab-key={key}
            data-dragged={lifted ? "" : undefined}
            onPointerDown={(event) => onPointerDown(event, key)}
            // A disabled button swallows the pointer, so its wrapper takes it (and shows its tooltip).
            title={session ? undefined : title}
            style={{
              transform: shift ? `translateX(${shift}px)` : undefined,
              display: "flex", alignItems: "center", flexShrink: 0,
              maxWidth: 220, minWidth: 0,
              background: selected || lifted ? "var(--bg-panel)" : "transparent",
              border: "1px solid var(--border)",
              borderBottom: selected ? "1px solid var(--bg-panel)" : "1px solid var(--border)",
              borderRadius: "8px 8px 0 0",
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={selected}
              disabled={!session}
              aria-keyshortcuts="Alt+Shift+ArrowLeft Alt+Shift+ArrowRight"
              onClick={() => { if (session) onSelect(session); }}
              onKeyDown={(event) => moveByKey(event, index)}
              title={awaitingInput ? t("sessionTabs.awaitingInput") : running ? t("sessionTabs.running") : title}
              style={{
                display: "flex", alignItems: "center", gap: 6,
                minWidth: 0, flex: 1,
                height: 30, padding: "0 4px 0 10px",
                background: "none", border: "none",
                color: selected ? "var(--text)" : "var(--text-muted)",
                cursor: session ? "pointer" : "default",
                pointerEvents: session ? undefined : "none",
                fontSize: 12, fontWeight: selected ? 600 : 400,
                textAlign: "left",
              }}
            >
              {(running || awaitingInput) && (
                <span
                  aria-hidden
                  className={running && !awaitingInput ? "live-status-dot live-pulse inline-block h-2 w-2 shrink-0 rounded-full bg-accent" : undefined}
                  style={awaitingInput
                    ? { flexShrink: 0, width: 8, height: 8, borderRadius: "50%", background: "var(--status-warning)" }
                    : { flexShrink: 0 }}
                />
              )}
              {category && <CategoryBadge category={category} />}
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
            </button>
            <button
              type="button"
              data-tab-close
              onClick={(e) => { e.stopPropagation(); closeTab(tab); }}
              title={t("sessionTabs.closeTab", { title })}
              aria-label={t("sessionTabs.closeTab", { title })}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                width: 22, height: 22, marginRight: 4, padding: 0, flexShrink: 0,
                background: "none", border: "none", borderRadius: 5,
                color: "var(--text-dim)", cursor: "pointer",
              }}
            >
              <X size={12} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
