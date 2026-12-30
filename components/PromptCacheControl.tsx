"use client";

import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { TimerOff } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { formatCompactNumber } from "@/lib/format";
import { getMenuBoundary } from "@/lib/menu-boundary";
import type { PromptCacheInfo } from "@/lib/prompt-cache";

const MINUTE = 60_000;

/** Lets the composer close the cache panel when its own context panel opens. */
export interface PromptCacheControlHandle {
  close: () => void;
}

export interface PromptCacheControlProps {
  /** Null renders nothing. */
  info: PromptCacheInfo | null;
  /** Display name of the selected model. */
  modelName: string;
  isMobile: boolean;
  /** A run is active: omp may keep the entry alive in ways the transcript does not show, so it is never called expired. */
  running?: boolean;
  /** Reports that the panel opened, so the composer can close its other panel. */
  onOpenChange?: (open: boolean) => void;
  ref?: Ref<PromptCacheControlHandle>;
}

/** Dollars with cents; anything under a cent says so instead of rounding up to one. */
function money(amount: number): string {
  return amount < 0.01 ? "<$0.01" : `$${amount.toFixed(2)}`;
}

/** Whole minutes an entry still shows: rounded up, and never fewer than one before it expires. */
function minutesLeft(expiresAt: number, now: number): number {
  return Math.max(1, Math.ceil((expiresAt - now) / MINUTE));
}

/**
 * The chip beside the context ring: whether the next message reads the provider's prompt cache.
 * Keeps its own clock, so only it re-renders when the shown minute turns or the entry expires.
 */
export function PromptCacheControl({ info, modelName, isMobile, running = false, onOpenChange, ref }: PromptCacheControlProps) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const setPanelOpen = useCallback((next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  }, [onOpenChange]);
  const close = useCallback(() => setPanelOpen(false), [setPanelOpen]);
  useImperativeHandle(ref, () => ({ close }), [close]);

  // The clock is read only for the entry it was set for; a new entry starts from the real time.
  const expiresAt = info?.kind === "entry" ? info.expiresAt : null;
  const [clock, setClock] = useState<{ expiresAt: number | null; now: number }>({ expiresAt: null, now: 0 });
  const now = expiresAt !== null && clock.expiresAt === expiresAt ? clock.now : Date.now();
  const expired = expiresAt !== null && now >= expiresAt;
  const minutes = expiresAt !== null ? minutesLeft(expiresAt, now) : 0;
  useEffect(() => {
    // An expired entry has nothing left to wait for.
    if (expiresAt === null || now >= expiresAt) return;
    const sync = () => setClock({ expiresAt, now: Date.now() });
    // Fires as the shown minute turns (the remaining time meets a whole minute), the last time at expiry.
    const timer = setTimeout(sync, (expiresAt - now) % MINUTE || MINUTE);
    // A background tab's timers are throttled: the truth arrives when the user comes back.
    document.addEventListener("visibilitychange", sync);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [expiresAt, now]);

  const wrapRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [maxHeight, setMaxHeight] = useState<number>();
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!open || !wrap) return;
    if (!isMobile) {
      // --ui-scale zooms <html>: rects are in painted pixels, styles are not.
      const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
      setMaxHeight(Math.max(160, (wrap.getBoundingClientRect().top - getMenuBoundary(wrap).top) / scale - 16));
    }
    returnFocusRef.current ??= document.activeElement instanceof HTMLElement ? document.activeElement : null;
    wrap.querySelector<HTMLElement>('[role="dialog"]')?.focus();
    return () => {
      const previous = returnFocusRef.current;
      returnFocusRef.current = null;
      const active = document.activeElement;
      if (previous?.isConnected && (active === document.body || wrap.contains(active))) previous.focus();
    };
  }, [open, isMobile]);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      const wrap = wrapRef.current;
      const popup = event.target instanceof Element
        ? event.target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')
        : null;
      if (!wrap?.querySelector('[role="dialog"]') || (popup && !wrap.contains(popup))) return;
      // Capture Escape before the composer or a global shortcut can act on it.
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    const onMouseDown = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("mousedown", onMouseDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("mousedown", onMouseDown);
    };
  }, [open, close]);

  if (!info || (running && expired)) return null;
  const entry = info.kind === "entry";
  const cold = !entry || expired;
  const cachedWord = t("promptCache.cached");
  const minutesText = t("promptCache.minutes", { minutes });
  // The warning word of a cold chip; null while the entry is alive.
  const stateWord = !entry ? t("promptCache.notCached") : expired ? t("promptCache.expired") : null;
  const label = stateWord ?? `${cachedWord} ${minutesText}`;
  const costs = entry && info.withCache !== null && info.withoutCache !== null
    ? { with: money(info.withCache), without: money(info.withoutCache) }
    : null;
  const sentence = !entry
    ? t("promptCache.nextOtherModel", { model: modelName, tokens: formatCompactNumber(info.tokens, locale) })
    : expired
      ? (info.withoutCache !== null
        ? t("promptCache.nextExpired", { without: money(info.withoutCache) })
        : t("promptCache.nextExpiredNoCost"))
      : (costs
        ? t("promptCache.nextCached", { with: costs.with, without: costs.without })
        : t("promptCache.nextCachedNoCost"));

  return (
    <div ref={wrapRef} className={`prompt-cache-wrap${isMobile ? " is-phone" : ""}`}>
      <button
        type="button"
        className={`prompt-cache-chip ui-focus-ring${cold ? " is-cold" : ""}${isMobile ? " is-phone" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        title={label}
        onClick={() => setPanelOpen(!open)}
      >
        <span className="prompt-cache-dot" aria-hidden="true" />
        {cold && <TimerOff className="prompt-cache-icon" size={12} strokeWidth={2} aria-hidden="true" />}
        <span className="prompt-cache-word">{stateWord ?? cachedWord}</span>
        {stateWord === null && <>{" "}<span>{minutesText}</span></>}
      </button>
      {open && (
        <div
          role="dialog"
          tabIndex={-1}
          aria-label={t("promptCache.title")}
          className="picker-panel"
          style={{
            position: isMobile ? "fixed" : "absolute",
            ...(isMobile
              ? { top: "calc(52px + var(--safe-top))", right: 8, width: "min(300px, calc(100vw - 16px))", maxHeight: "calc(100dvh - 68px - var(--safe-top))" }
              : { bottom: "calc(100% + 8px)", right: 0, width: 300, maxWidth: "calc(100vw - 32px)", maxHeight }),
            overflowY: "auto",
            zIndex: 60,
          }}
        >
          <div className="picker-panel-header">
            <span className="picker-panel-title">{t("promptCache.title")}</span>
            <span className="picker-panel-count">{stateWord ?? minutesText}</span>
          </div>
          <div className="prompt-cache-body">
            <p>{sentence}</p>
            {costs && (
              <div className="prompt-cache-costs">
                <span>{t("promptCache.withCache")}</span>
                <b className={expired ? undefined : "on"}>{costs.with}</b>
                <span>{t("promptCache.withoutCache")}</span>
                <b className={expired ? "on is-cold" : undefined}>{costs.without}</b>
              </div>
            )}
            <p className="prompt-cache-note">{entry && !expired ? t("promptCache.staysCached", { minutes }) : t("promptCache.againAfter")}</p>
            {costs && <p className="prompt-cache-note">{t("promptCache.priceNote")}</p>}
          </div>
        </div>
      )}
    </div>
  );
}
