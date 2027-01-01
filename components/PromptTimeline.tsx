"use client";

import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { filterTimelinePrompts, formatPromptTime, sampleTimelinePrompts, type TimelineMatch, type TimelinePrompt } from "@/lib/prompt-timeline";

export interface PromptTimelineProps {
  /** Oldest first; [] renders nothing. */
  prompts: readonly TimelinePrompt[];
  activeKey: string | null;
  /** A jump on its way: its bar and row pulse. */
  pendingKey: string | null;
  touch: boolean;
  /** The chat scroller: the touch handle shows while it scrolls. */
  scroller: RefObject<HTMLElement | null>;
  onPick(prompt: TimelinePrompt): void;
}

const MAX_BARS = 20;
const MIN_BARS = 3;
/** Row pitch of the rail in CSS pixels (`.prompt-timeline-tick`). */
const BAR_PITCH = 11;
/** Fixed row and header heights of the panel (`.prompt-timeline-row`, `.prompt-timeline-header`). */
const ROW_HEIGHT = 68;
const HEADER_HEIGHT = 52;
const PANEL_WIDTH = 360;
const HOVER_OPEN_MS = 350;
/** Lets the pointer cross from the rail to the panel. */
const LEAVE_CLOSE_MS = 200;
const HANDLE_IDLE_MS = 2500;
const OVERSCAN = 5;
/** The rendered slice moves in steps of this many rows, so most list scroll frames change no state. */
const WINDOW_STEP = 4;

interface PanelState {
  /** The highlighted prompt, kept while the query narrows the list; null: the last one. */
  selectedKey: string | null;
  query: string;
  /** Where the highlight lands in the list: the middle (opening, rail hover) or just into view (stepping). */
  align: "center" | "nearest";
  /** Opened from the keyboard: the search field takes the focus. */
  search?: boolean;
}

const contentHeight = (count: number) => HEADER_HEIGHT + count * ROW_HEIGHT + 2;
const windowStep = (scrollTop: number) => Math.floor(scrollTop / (ROW_HEIGHT * WINDOW_STEP)) * WINDOW_STEP;

function wheelPixels(event: WheelEvent, list: HTMLElement): number {
  if (event.deltaMode === 1) return event.deltaY * 18;
  if (event.deltaMode === 2) return event.deltaY * list.clientHeight;
  return event.deltaY;
}

/** The highlighted result: the chosen prompt, else the first match after it, else the last match. */
function selectedResult(results: readonly TimelineMatch[], prompts: readonly TimelinePrompt[], key: string | null): number {
  const from = key === null ? -1 : prompts.findIndex((prompt) => prompt.key === key);
  if (from < 0) return results.length - 1;
  for (let i = 0, next = 0; i < prompts.length && next < results.length; i++) {
    if (prompts[i] !== results[next].prompt) continue;
    if (i >= from) return next;
    next++;
  }
  return results.length - 1;
}

function RowText({ text, match }: { text: string; match: TimelineMatch["match"] }) {
  if (!match) return text;
  // A match past the two visible lines is brought to the front.
  let from = 0;
  if (match.start > 60) {
    const space = text.lastIndexOf(" ", match.start - 20);
    from = space >= match.start - 40 ? space + 1 : match.start - 30;
    const code = text.charCodeAt(from);
    if (code >= 0xdc00 && code <= 0xdfff) from--;
  }
  return (
    <>
      {from > 0 && "…"}
      {text.slice(from, match.start)}
      <mark>{text.slice(match.start, match.end)}</mark>
      {text.slice(match.end)}
    </>
  );
}

function TimelinePanel({ prompts, activeKey, pendingKey, state, autoFocus, listRef, inputRef, onChange, onPick, onClose }: {
  prompts: readonly TimelinePrompt[];
  activeKey: string | null;
  pendingKey: string | null;
  state: PanelState;
  /** Where the focus goes on opening; none for a panel opened by hovering. */
  autoFocus?: "search" | "panel";
  listRef: RefObject<HTMLDivElement | null>;
  inputRef: RefObject<HTMLInputElement | null>;
  onChange: (patch: Partial<PanelState>) => void;
  onPick: (prompt: TimelinePrompt) => void;
  onClose: () => void;
}) {
  const { t, tn, locale } = useI18n();
  const listId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const [firstRow, setFirstRow] = useState(0);
  const { query, selectedKey, align } = state;
  const results = useMemo(() => filterTimelinePrompts(prompts, query), [prompts, query]);
  const selected = selectedResult(results, prompts, selectedKey);
  const placement = useRef({ selected, count: results.length, align });
  placement.current = { selected, count: results.length, align };

  // Only a new highlight or query moves the list: a prompt arriving leaves the reader's scroll alone.
  useLayoutEffect(() => {
    const list = listRef.current;
    const { selected, count, align } = placement.current;
    if (!list || selected < 0) return;
    const height = list.clientHeight;
    const top = selected * ROW_HEIGHT;
    let next = list.scrollTop;
    if (align === "center") next = top - (height - ROW_HEIGHT) / 2;
    else if (top < next) next = top;
    else if (top + ROW_HEIGHT > next + height) next = top + ROW_HEIGHT - height;
    next = Math.max(0, Math.min(next, count * ROW_HEIGHT - height));
    list.scrollTop = next;
    setFirstRow(windowStep(next));
  }, [selectedKey, query, listRef]);

  useLayoutEffect(() => {
    const target = autoFocus === "search" ? inputRef.current : autoFocus === "panel" ? panelRef.current : null;
    target?.focus({ preventScroll: true });
  }, [autoFocus, inputRef]);

  // The wheel over the header scrolls the list too; over the list the browser does.
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const onWheel = (event: WheelEvent) => {
      const list = listRef.current;
      if (!list || event.ctrlKey || list.contains(event.target as Node)) return;
      event.preventDefault();
      list.scrollTop += wheelPixels(event, list);
    };
    panel.addEventListener("wheel", onWheel, { passive: false });
    return () => panel.removeEventListener("wheel", onWheel);
  }, [listRef]);

  // No list is taller than the window, so this covers the visible rows without measuring.
  const visible = Math.ceil(window.innerHeight / ROW_HEIGHT);
  const start = Math.max(0, Math.min(firstRow, results.length - visible) - OVERSCAN);
  const end = Math.min(results.length, start + visible + 2 * OVERSCAN);

  const step = (to: number) => {
    const result = results[to];
    if (result) onChange({ selectedKey: result.prompt.key, align: "nearest" });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const plain = !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    if (event.key === "Escape") {
      if (query) {
        onChange({ query: "", align: "center" });
        inputRef.current?.focus();
      } else {
        onClose();
      }
    } else if (plain && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      step(selected + (event.key === "ArrowDown" ? 1 : -1));
    } else if (plain && event.key === "Enter" && event.target === inputRef.current) {
      if (results[selected]) onPick(results[selected].prompt);
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div ref={panelRef} className="prompt-timeline-panel" role="dialog" aria-label={t("promptTimeline.label")} tabIndex={-1} onKeyDown={onKeyDown}>
      <div className="prompt-timeline-header">
        <span className="prompt-timeline-count" role="status">
          {query.trim() ? t("promptTimeline.matches", { shown: results.length, total: prompts.length }) : tn("promptTimeline.count", prompts.length)}
        </span>
        <div className="prompt-timeline-search">
          <Search size={14} strokeWidth={1.8} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={selected >= start && selected < end ? `${listId}-${selected}` : undefined}
            aria-label={t("promptTimeline.search")}
            placeholder={t("promptTimeline.search")}
            autoComplete="off"
            spellCheck={false}
            enterKeyHint="go"
            value={query}
            onChange={(event) => onChange({ query: event.target.value, align: "center" })}
          />
          {query && (
            <button
              type="button"
              className="prompt-timeline-clear ui-focus-ring"
              aria-label={t("promptTimeline.clear")}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                // The button goes with the query: a focus on it moves to the field.
                if (document.activeElement === event.currentTarget) inputRef.current?.focus();
                onChange({ query: "", align: "center" });
              }}
            >
              <X size={13} strokeWidth={2} aria-hidden="true" />
            </button>
          )}
        </div>
        <button type="button" className="prompt-timeline-button ui-focus-ring" aria-label={t("promptTimeline.previous")} disabled={selected <= 0} onMouseDown={(event) => event.preventDefault()} onClick={() => step(selected - 1)}>
          <ChevronUp size={15} strokeWidth={1.8} aria-hidden="true" />
        </button>
        <button type="button" className="prompt-timeline-button ui-focus-ring" aria-label={t("promptTimeline.next")} disabled={selected < 0 || selected >= results.length - 1} onMouseDown={(event) => event.preventDefault()} onClick={() => step(selected + 1)}>
          <ChevronDown size={15} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>
      <div ref={listRef} id={listId} className="prompt-timeline-list" role="listbox" aria-label={t("promptTimeline.label")} tabIndex={-1} onScroll={(event) => setFirstRow(windowStep(event.currentTarget.scrollTop))}>
        {results.length === 0 ? (
          <div className="prompt-timeline-empty">{t("promptTimeline.noMatches")}</div>
        ) : (
          <div className="prompt-timeline-rows" role="presentation" style={{ height: results.length * ROW_HEIGHT }}>
            {results.slice(start, end).map(({ prompt, match }, offset) => {
              const index = start + offset;
              const time = formatPromptTime(prompt.at, undefined, locale);
              return (
                <div
                  key={prompt.key}
                  id={`${listId}-${index}`}
                  className="prompt-timeline-row"
                  role="option"
                  aria-selected={index === selected}
                  aria-current={prompt.key === activeKey ? "true" : undefined}
                  aria-busy={prompt.key === pendingKey || undefined}
                  aria-posinset={index + 1}
                  aria-setsize={results.length}
                  style={{ top: index * ROW_HEIGHT }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onPick(prompt)}
                >
                  <span className="prompt-timeline-text">
                    {prompt.text ? <RowText text={prompt.text} match={match} /> : prompt.images && <span className="prompt-timeline-tag">{t("promptTimeline.image")}</span>}
                  </span>
                  <span className="prompt-timeline-meta">
                    {prompt.at !== null && time.label && <time dateTime={new Date(prompt.at).toISOString()} title={time.title}>{time.label}</time>}
                    {prompt.queued && <span className="prompt-timeline-tag">{t("promptTimeline.queued")}</span>}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

type FormProps = Omit<PromptTimelineProps, "touch">;

/** Fine pointer: the sampled rail at the right edge, its panel beside it. */
function RailTimeline({ prompts, activeKey, pendingKey, onPick }: Omit<FormProps, "scroller">) {
  const { t } = useI18n();
  const [panel, setPanel] = useState<PanelState | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [maxBars, setMaxBars] = useState(MAX_BARS);
  const rootRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const hoverRef = useRef<string | null>(null);
  /** What had the focus before the panel took it: the composer, or the bar the panel was opened from. */
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const insideRef = useRef(false);
  const scrubbingRef = useRef(false);
  const open = panel !== null;

  const bars = useMemo(() => {
    let index = 0;
    // The sample keeps the list's order and objects, so one pass finds every position.
    return sampleTimelinePrompts(prompts, maxBars, [activeKey, pendingKey]).map((prompt) => {
      while (prompts[index] !== prompt) index++;
      return { prompt, index };
    });
  }, [prompts, maxBars, activeKey, pendingKey]);
  const shown = (key: string | null) => key !== null && bars.some((bar) => bar.prompt.key === key);
  const tabKey = shown(focusedKey) ? focusedKey : shown(activeKey) ? activeKey : bars[bars.length - 1].prompt.key;
  const litKey = panel ? panel.selectedKey : hoveredKey;

  const stopOpen = useCallback(() => {
    if (openTimer.current !== null) window.clearTimeout(openTimer.current);
    openTimer.current = null;
  }, []);
  const stopClose = useCallback(() => {
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);
  useEffect(() => () => {
    stopOpen();
    stopClose();
  }, [stopOpen, stopClose]);

  const show = useCallback((selectedKey: string | null, search?: boolean) => {
    setPanel({ selectedKey, query: "", align: "center", search });
  }, []);
  const change = useCallback((patch: Partial<PanelState>) => setPanel((current) => current && { ...current, ...patch }), []);
  /** Moves an open panel's highlight with the rail, unless a search is narrowing the list. */
  const follow = (key: string) => setPanel((current) => (current && !current.query ? { ...current, selectedKey: key, align: "center" } : current));

  const close = useCallback(() => {
    stopOpen();
    stopClose();
    // The panel leaves from under the pointer without a leave event.
    insideRef.current = false;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && slotRef.current?.contains(focused)) {
      if (returnFocusRef.current?.isConnected) returnFocusRef.current.focus({ preventScroll: true });
      else focused.blur();
    }
    setPanel(null);
  }, [stopOpen, stopClose]);

  const pick = (prompt: TimelinePrompt) => {
    close();
    onPick(prompt);
  };

  const enter = () => {
    insideRef.current = true;
    stopClose();
  };
  const leave = () => {
    insideRef.current = false;
    stopOpen();
    stopClose();
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      const input = inputRef.current;
      // A reader who is searching keeps the panel without the pointer over it.
      if (input && (input === document.activeElement || input.value)) return;
      close();
    }, LEAVE_CLOSE_MS);
  };

  const scheduleOpen = () => {
    if (openTimer.current !== null) return;
    openTimer.current = window.setTimeout(() => {
      openTimer.current = null;
      show(hoverRef.current);
    }, HOVER_OPEN_MS);
  };

  const hover = (prompt: TimelinePrompt, event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    hoverRef.current = prompt.key;
    setHoveredKey(prompt.key);
    // Dragging along the rail scrubs through the chat; earlier history is only loaded by a click.
    if (scrubbingRef.current && (event.buttons & 1) !== 0) {
      if (prompt.loaded || prompt.queued) onPick(prompt);
    } else if (open) {
      follow(prompt.key);
    } else {
      scheduleOpen();
    }
  };

  const onBarKeyDown = (event: KeyboardEvent, position: number, key: string) => {
    if (event.key === "Escape") {
      stopOpen();
      if (!open) return;
      close();
    } else if (event.altKey && event.key === "ArrowDown" && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      stopOpen();
      if (inputRef.current) inputRef.current.focus({ preventScroll: true });
      else show(key, true);
    } else {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const next = event.key === "ArrowUp" ? position - 1
        : event.key === "ArrowDown" ? position + 1
          : event.key === "Home" ? 0
            : event.key === "End" ? bars.length - 1
              : null;
      if (next === null) return;
      railRef.current?.querySelectorAll("button")[Math.max(0, Math.min(bars.length - 1, next))].focus({ preventScroll: true });
    }
    event.preventDefault();
    event.stopPropagation();
  };

  // As many bars as fit 70% of the chat's height.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => {
      const height = root.clientHeight;
      setMaxBars(height > 0 ? Math.max(MIN_BARS, Math.min(MAX_BARS, Math.floor((height * 0.7) / BAR_PITCH))) : MAX_BARS);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  // The wheel over the rail scrolls the prompt list, opening it first; the chat stays where it is.
  useEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      event.preventDefault();
      const list = listRef.current;
      if (list) {
        list.scrollTop += wheelPixels(event, list);
      } else {
        stopOpen();
        show(hoverRef.current);
      }
    };
    rail.addEventListener("wheel", onWheel, { passive: false });
    return () => rail.removeEventListener("wheel", onWheel);
  }, [show, stopOpen]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: Event) => {
      if (rootRef.current?.contains(event.target as Node)) return;
      stopClose();
      setPanel(null);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [open, stopClose]);

  // A hovered panel leaves the focus in the composer: Escape closes it there too, before it could stop a run.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      // The panel and the bars handle their own; a dialog or menu that has the focus goes first.
      if (rootRef.current?.contains(target) || target?.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, close]);

  return (
    <div
      ref={rootRef}
      className="prompt-timeline"
      onBlur={(event) => {
        // Tabbing away closes; a press outside is handled above.
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget) && !inputRef.current?.value && !insideRef.current) setPanel(null);
      }}
    >
      {panel && (
        <div
          ref={slotRef}
          className="prompt-timeline-slot"
          style={{ ["--prompt-timeline-height" as string]: `${contentHeight(prompts.length)}px` }}
          onPointerEnter={enter}
          onPointerLeave={leave}
          onFocus={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) returnFocusRef.current = event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null;
          }}
        >
          <TimelinePanel
            prompts={prompts}
            activeKey={activeKey}
            pendingKey={pendingKey}
            state={panel}
            autoFocus={panel.search ? "search" : undefined}
            listRef={listRef}
            inputRef={inputRef}
            onChange={change}
            onPick={pick}
            onClose={close}
          />
        </div>
      )}
      <div
        ref={railRef}
        className="prompt-timeline-rail"
        role="toolbar"
        aria-orientation="vertical"
        aria-label={t("promptTimeline.label")}
        onPointerEnter={enter}
        onPointerLeave={() => {
          hoverRef.current = null;
          setHoveredKey(null);
          leave();
        }}
      >
        {bars.map(({ prompt, index }, position) => {
          const tabStop = prompt.key === tabKey;
          return (
            <button
              key={prompt.key}
              type="button"
              className="prompt-timeline-tick ui-focus-ring"
              tabIndex={tabStop ? 0 : -1}
              aria-label={t("promptTimeline.jump", { index: index + 1, total: prompts.length, text: prompt.text || t("promptTimeline.image") })}
              aria-current={prompt.key === activeKey ? "true" : undefined}
              aria-busy={prompt.key === pendingKey || undefined}
              aria-haspopup={tabStop ? "dialog" : undefined}
              aria-expanded={tabStop ? open : undefined}
              aria-keyshortcuts={tabStop ? "Alt+ArrowDown" : undefined}
              data-lit={prompt.key === litKey || undefined}
              // Keeps the focus where it is (the composer) and starts no text selection.
              onMouseDown={(event) => event.preventDefault()}
              onPointerDown={(event) => {
                stopOpen();
                if (event.button !== 0 || event.pointerType === "touch") return;
                scrubbingRef.current = true;
                window.addEventListener("pointerup", () => { scrubbingRef.current = false; }, { once: true });
              }}
              onPointerEnter={(event) => hover(prompt, event)}
              onFocus={() => {
                setFocusedKey(prompt.key);
                follow(prompt.key);
              }}
              onKeyDown={(event) => onBarKeyDown(event, position, prompt.key)}
              onClick={() => pick(prompt)}
            >
              <span aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Shows the handle while the reader scrolls the chat; the chat following a reply is not the reader. */
function useScrollReveal(scroller: RefObject<HTMLElement | null>, handleRef: RefObject<HTMLButtonElement | null>): () => void {
  const timer = useRef<number | null>(null);
  const attached = useRef<{ element: HTMLElement; detach: () => void } | null>(null);
  // A DOM attribute, not state: scroll frames render nothing.
  const reveal = useCallback(() => {
    const handle = handleRef.current;
    if (!handle) return;
    handle.setAttribute("data-shown", "");
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => handle.removeAttribute("data-shown"), HANDLE_IDLE_MS);
  }, [handleRef]);

  // After every render: the scroller can mount, or be replaced, after the handle.
  useEffect(() => {
    const element = scroller.current;
    if (element === (attached.current?.element ?? null)) return;
    attached.current?.detach();
    attached.current = null;
    if (!element) return;
    let until = 0;
    let touched = 0;
    const onIntent = () => {
      touched = Date.now();
      until = touched + 800;
    };
    const onScroll = () => {
      const now = Date.now();
      if (now >= until) return;
      // The glide after a flick still counts, for a few seconds at most.
      if (now - touched < 4000) until = Math.max(until, now + 200);
      reveal();
    };
    element.addEventListener("touchmove", onIntent, { passive: true });
    element.addEventListener("wheel", onIntent, { passive: true });
    element.addEventListener("scroll", onScroll, { passive: true });
    attached.current = {
      element,
      detach: () => {
        element.removeEventListener("touchmove", onIntent);
        element.removeEventListener("wheel", onIntent);
        element.removeEventListener("scroll", onScroll);
      },
    };
  });
  useEffect(() => () => {
    attached.current?.detach();
    attached.current = null;
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  return reveal;
}

/** The visible part of the page in CSS pixels; it shrinks above a soft keyboard. */
function readViewport() {
  // Interface Scale zooms the page; the visual viewport reports unzoomed pixels.
  const scale = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
  const view = window.visualViewport;
  return {
    left: (view?.offsetLeft ?? 0) / scale,
    top: (view?.offsetTop ?? 0) / scale,
    width: (view?.width ?? window.innerWidth) / scale,
    height: (view?.height ?? window.innerHeight) / scale,
  };
}

/** Holds the panel on a touch screen: fixed, inside the visible viewport, sized by the number of prompts
 *  so a search never resizes it. */
function TouchSheet({ count, sheetRef, children }: { count: number; sheetRef: RefObject<HTMLDivElement | null>; children: React.ReactNode }) {
  const [view, setView] = useState(readViewport);
  useEffect(() => {
    const update = () => setView(readViewport());
    const visual = window.visualViewport;
    visual?.addEventListener("resize", update);
    visual?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      visual?.removeEventListener("resize", update);
      visual?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, []);
  const width = Math.min(PANEL_WIDTH, view.width - 24);
  // 70% of the view, but enough rows above a keyboard; always a strip left to tap outside.
  const height = Math.min(contentHeight(count), view.height - 48, Math.max(view.height * 0.7, 320));
  return (
    <div ref={sheetRef} className="prompt-timeline-sheet" style={{ left: view.left + view.width - width - 12, top: view.top + (view.height - height) / 2, width, height }}>
      {children}
    </div>
  );
}

/** Coarse pointer: a count handle that shows while the chat scrolls, and the panel over the chat. */
function TouchTimeline({ prompts, activeKey, pendingKey, scroller, onPick }: FormProps) {
  const { t } = useI18n();
  const [panel, setPanel] = useState<PanelState | null>(null);
  const handleRef = useRef<HTMLButtonElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const reveal = useScrollReveal(scroller, handleRef);
  const change = useCallback((patch: Partial<PanelState>) => setPanel((current) => current && { ...current, ...patch }), []);

  const close = () => {
    if (sheetRef.current?.contains(document.activeElement)) handleRef.current?.focus({ preventScroll: true });
    setPanel(null);
    reveal();
  };
  const pick = (prompt: TimelinePrompt) => {
    close();
    onPick(prompt);
  };

  return (
    <div className="prompt-timeline">
      <button
        ref={handleRef}
        type="button"
        className="prompt-timeline-handle ui-focus-ring"
        data-open={panel ? "" : undefined}
        aria-label={t("promptTimeline.open", { count: prompts.length })}
        aria-haspopup="dialog"
        aria-expanded={panel !== null}
        onClick={() => setPanel({ selectedKey: activeKey, query: "", align: "center" })}
      >
        <span aria-hidden="true">{prompts.length}</span>
      </button>
      {panel && createPortal(
        <>
          <div className="prompt-timeline-backdrop" onClick={close} />
          <TouchSheet count={prompts.length} sheetRef={sheetRef}>
            {/* The focus goes to the panel, not the field: no soft keyboard until the reader asks for it. */}
            <TimelinePanel
              prompts={prompts}
              activeKey={activeKey}
              pendingKey={pendingKey}
              state={panel}
              autoFocus="panel"
              listRef={listRef}
              inputRef={inputRef}
              onChange={change}
              onPick={pick}
              onClose={close}
            />
          </TouchSheet>
        </>,
        document.body,
      )}
    </div>
  );
}

/** The owner's own prompts beside the chat. Everything overlays it; nothing in the chat moves. */
export const PromptTimeline = memo(function PromptTimeline({ touch, scroller, ...props }: PromptTimelineProps) {
  if (props.prompts.length === 0) return null;
  return touch ? <TouchTimeline {...props} scroller={scroller} /> : <RailTimeline {...props} />;
});
