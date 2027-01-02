"use client";

import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { Check, TimerOff } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { formatCompactNumber } from "@/lib/format";
import { getMenuBoundary } from "@/lib/menu-boundary";
import {
  compareModelCosts,
  comparisonRows,
  modelKey,
  UNDECLARED_LIFETIME_MS,
  type ChatCacheStats,
  type PromptCacheInfo,
  type PromptCacheModel,
} from "@/lib/prompt-cache";
import { money, verdictText, type ModelOption } from "./ChatInput-model-options";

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
  /** The chat's cache statistics; with `models` they make the table. Null leaves the table out. */
  stats: ChatCacheStats | null;
  /** The models the table may list (`comparisonRows`): the priced ones the picker shows, and the selected and the base one. */
  models: ModelOption[];
  /** `provider:modelId` of the most used models, most used first. */
  recentModels: readonly string[];
  /** The composer's selected model; null under automatic selection. */
  selected: PromptCacheModel | null;
  /** Picks a model as the picker does; without it the rows only tell. */
  onPickModel?: (provider: string, modelId: string) => void;
  /** Reports that the panel opened, so the composer can close its other panel. */
  onOpenChange?: (open: boolean) => void;
  ref?: Ref<PromptCacheControlHandle>;
}

/** Whole minutes an entry still shows: rounded up, and never fewer than one before it expires. */
function minutesLeft(expiresAt: number, now: number): number {
  return Math.max(1, Math.ceil((expiresAt - now) / MINUTE));
}

/**
 * The chip beside the context ring: whether the next message reads the provider's prompt cache, and in its panel
 * what the next message costs with each model. Keeps its own clock, so only it re-renders when the shown minute
 * turns or an entry expires.
 */
export function PromptCacheControl({ info, modelName, isMobile, running = false, stats, models, recentModels, selected, onPickModel, onOpenChange, ref }: PromptCacheControlProps) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  // The comparison's own clock, read as the panel opens: the chip's stops once its entry has expired.
  const [comparedAt, setComparedAt] = useState(0);
  const setPanelOpen = useCallback((next: boolean) => {
    if (next) setComparedAt(Date.now());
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

  const baseKey = stats ? modelKey(stats.base.provider, stats.base.modelId) : null;
  // The comparison, only while open. An entry of the table that expires while it is open changes the numbers.
  const rows = useMemo(
    () => (open && stats ? comparisonRows(models, recentModels, stats, selected) : []),
    [open, stats, models, recentModels, selected],
  );
  const costs = useMemo(
    () => (open && stats ? compareModelCosts(stats, rows, { now: comparedAt, running }) : null),
    [open, stats, rows, comparedAt, running],
  );
  useEffect(() => {
    if (!open || !stats) return;
    const sync = () => setComparedAt(Date.now());
    let next: number | null = null;
    for (const [key, entry] of stats.models) {
      // A run keeps the base's entry alive.
      if (entry.time === null || (running && key === baseKey)) continue;
      const expiry = entry.time + (entry.lifetime ?? UNDECLARED_LIFETIME_MS);
      if (expiry > comparedAt && (next === null || expiry < next)) next = expiry;
    }
    if (next === null) return;
    const timer = setTimeout(sync, Math.max(0, next - Date.now()));
    document.addEventListener("visibilitychange", sync);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [open, stats, running, baseKey, comparedAt]);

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
  const selectedKey = selected ? modelKey(selected.provider, selected.modelId) : null;
  const selectedCost = costs && selectedKey !== null ? costs.get(selectedKey) : undefined;
  const tokensText = formatCompactNumber(info.kind === "otherModel" ? info.tokens : stats?.size ?? 0, locale);
  const tooLong = selectedCost?.verdict?.kind === "tooLong";
  // The selected model's figures; without a price the sentence has no numbers and the table is left out.
  const first = selectedCost?.first ?? null;
  const fresh = selectedCost?.fresh ?? null;
  const priced = first !== null && fresh !== null ? { first, fresh } : null;
  const sentence = tooLong
    ? t("promptCache.tooLong")
    : !entry
    ? (priced
      ? t("promptCache.nextOtherModelCost", { model: modelName, tokens: tokensText, cost: money(priced.first) })
      : t("promptCache.nextOtherModel", { model: modelName, tokens: tokensText }))
    : expired
      ? (priced
        ? t("promptCache.nextExpired", { without: money(priced.fresh) })
        : t("promptCache.nextExpiredNoCost"))
      : (priced
        ? t("promptCache.nextCached", { with: money(priced.first), without: money(priced.fresh) })
        : t("promptCache.nextCachedNoCost"));
  const table = priced !== null || tooLong;
  const baseIsSelected = baseKey !== null && baseKey === selectedKey;
  const baseEntry = baseKey !== null ? stats?.models.get(baseKey) : undefined;
  const baseName = models.find((model) => modelKey(model.provider, model.modelId) === baseKey)?.name ?? stats?.base.modelId;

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
              ? { top: "calc(52px + var(--safe-top))", right: 8, width: "min(340px, calc(100vw - 16px))", maxHeight: "calc(100dvh - 68px - var(--safe-top))" }
              : { bottom: "calc(100% + 8px)", right: 0, width: 340, maxWidth: "calc(100vw - 32px)", maxHeight }),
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
            {table && (
              <div className="prompt-cache-table">
                <div className="prompt-cache-table-head" aria-hidden="true">
                  <span />
                  <span />
                  <span>{t("promptCache.firstMessage")}</span>
                  <span>{t("promptCache.eachStep")}</span>
                </div>
                {rows.map((row) => {
                  const key = modelKey(row.provider, row.modelId);
                  const rowCost = costs?.get(key);
                  const isSelected = key === selectedKey;
                  const verdict = verdictText(t, rowCost?.verdict ?? null, baseIsSelected);
                  return (
                    <button
                      type="button"
                      key={key}
                      className="prompt-cache-row"
                      data-active={isSelected}
                      aria-current={isSelected ? "true" : undefined}
                      disabled={!onPickModel}
                      onClick={() => {
                        // The selected row only closes.
                        if (!isSelected) onPickModel?.(row.provider, row.modelId);
                        close();
                      }}
                    >
                      <span className="picker-check">{isSelected && <Check size={11} strokeWidth={2.4} aria-hidden="true" />}</span>
                      {/* Spaces keep the cells apart in the row's name; the grid shows none of them. */}
                      <span className="prompt-cache-row-main" data-wide={rowCost?.first == null || undefined}>
                        <span className="prompt-cache-row-name">{row.name || row.modelId}</span>
                        {" "}
                        {verdict && <span className="prompt-cache-row-verdict">{verdict}</span>}
                      </span>
                      {rowCost?.first != null && rowCost.step !== null && (
                        <>
                          {" "}
                          <b><span className="sr-only">{t("promptCache.firstMessage")}</span>{" "}{money(rowCost.first)}</b>
                          {" "}
                          <b><span className="sr-only">{t("promptCache.eachStep")}</span>{" "}{money(rowCost.step)}</b>
                        </>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
            {!tooLong && <p className="prompt-cache-note">{entry && !expired ? t("promptCache.staysCached", { minutes }) : t("promptCache.againAfter")}</p>}
            {table && <p className="prompt-cache-note">{t("promptCache.priceNote", { tokens: tokensText })}</p>}
            {table && baseEntry && baseEntry.time !== null && baseEntry.lifetime === null && (
              <p className="prompt-cache-note">{t("promptCache.noLifetime", { model: baseName ?? "" })}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
