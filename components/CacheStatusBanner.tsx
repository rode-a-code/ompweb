"use client";

import { useEffect, useRef, useState } from "react";
import { Check, CloudOff } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useSessionLoadProgress } from "@/lib/session-load-progress";
import type { SessionCacheState } from "@/hooks/useAgentSession";
import { formatBytes } from "./HostResources";

interface CacheStatusBannerProps {
  state: SessionCacheState;
  /** When the copy on screen was last confirmed by the server. */
  cachedAt: number | null;
  onRetry: () => void;
  /** Distance from the transcript box's bottom edge (the attachment chips sit below the pill). */
  bottom?: number;
}

const CACHED_SHOW_DELAY_MS = 400;
const DONE_HOLD_MS = 2600;
const DONE_FADE_MS = 700;
const WAIT_NOTE_AFTER_SECONDS = 3;

type Phase = "hidden" | "cached" | "done" | "stale";

function cachedTime(cachedAt: number | null, locale: string, now: Date): string {
  if (cachedAt === null) return "";
  const at = new Date(cachedAt);
  const sameDay = at.getFullYear() === now.getFullYear()
    && at.getMonth() === now.getMonth()
    && at.getDate() === now.getDate();
  return sameDay
    ? at.toLocaleTimeString(locale, { timeStyle: "short" })
    : at.toLocaleString(locale, { dateStyle: "short", timeStyle: "short" });
}

/**
 * What a saved copy of the transcript says about itself, as a pill floating at
 * the bottom of the transcript: "updating" once the server takes a moment to
 * answer, a brief confirmation when it has, and a read-only "offline" pill
 * with Retry when it could not be reached. Nothing renders for a live
 * transcript the pill was not already reporting on.
 */
export function CacheStatusBanner({ state, cachedAt, onRetry, bottom = 8 }: CacheStatusBannerProps) {
  const { t, locale } = useI18n();
  const isMobile = useIsMobile();
  const progress = useSessionLoadProgress();
  const [phase, setPhase] = useState<Phase>(() => (state === "stale" ? "stale" : "hidden"));
  const [fading, setFading] = useState(false);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  const shown: Phase =
    state === "stale"
      ? "stale"
      : state === "cached"
        ? phase === "cached" || phase === "stale" ? "cached" : "hidden"
        : phase === "hidden" ? "hidden" : "done";

  useEffect(() => {
    if (state === "cached") {
      setFading(false);
      // A retry goes on in the offline pill's place, without a gap.
      if (phaseRef.current === "stale") {
        setPhase("cached");
        return;
      }
      setPhase("hidden");
      const show = setTimeout(() => setPhase("cached"), CACHED_SHOW_DELAY_MS);
      return () => clearTimeout(show);
    }
    if (state === "stale") {
      setFading(false);
      setPhase("stale");
      return;
    }
    // Live: only report the moment for a pill that was already on screen.
    if (phaseRef.current !== "cached" && phaseRef.current !== "stale") return;
    setPhase("done");
    setFading(false);
    const reduced = typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let fade: NodeJS.Timeout | undefined;
    const hold = setTimeout(() => {
      if (reduced) {
        setPhase("hidden");
        return;
      }
      setFading(true);
      fade = setTimeout(() => {
        setFading(false);
        setPhase("hidden");
      }, DONE_FADE_MS);
    }, DONE_HOLD_MS);
    return () => {
      clearTimeout(hold);
      clearTimeout(fade);
    };
  }, [state]);

  const waitingSince = state === "cached" && progress && !progress.download ? progress.startedAt : null;
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (waitingSince === null) return;
    const timer = setInterval(() => setNow(performance.now()), 500);
    return () => clearInterval(timer);
  }, [waitingSince]);
  const waitSeconds = waitingSince === null ? 0 : Math.floor((now - waitingSince) / 1000);

  if (shown === "hidden") return null;

  const download = progress?.download ?? null;
  const receivedBytes = download?.receivedBytes ?? 0;
  const totalBytes = download?.totalBytes ?? null;
  const percent = totalBytes === null
    ? null
    : totalBytes > 0 ? Math.min(100, Math.max(0, (receivedBytes / totalBytes) * 100)) : 0;
  let detail: string | null = null;
  if (download) {
    const received = formatBytes(receivedBytes);
    detail = totalBytes === null
      ? received
      : t("chatWindow.loadOfTotal", { received, total: formatBytes(totalBytes) });
  } else if (waitSeconds >= WAIT_NOTE_AFTER_SECONDS) {
    detail = t("sessionCache.waited", { seconds: waitSeconds });
  }

  const time = cachedTime(cachedAt, locale, new Date());
  const fullOffline = t("sessionCache.offline", { time });
  const offline = isMobile ? t("sessionCache.offlineShort", { time }) : fullOffline;

  return (
    <div
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        bottom,
        zIndex: 37,
        display: "flex",
        justifyContent: "center",
        pointerEvents: "none",
      }}
    >
      <div
        role="status"
        data-cache-state={shown}
        className={`session-cache-pill${shown === "done" && fading ? " is-fading" : ""}`}
        title={shown === "stale" ? fullOffline : undefined}
        style={{ maxWidth: isMobile ? "calc(100% - 2 * 60px)" : "calc(100% - 2 * 92px)" }}
      >
        {shown === "cached" && (
          <>
            {percent === null ? (
              <span className="session-cache-ring is-indeterminate" aria-hidden="true" />
            ) : (
              <span
                className="session-cache-ring is-determinate"
                aria-hidden="true"
                style={{ background: `conic-gradient(var(--accent) ${percent}%, color-mix(in srgb, var(--text) 14%, transparent) 0)` }}
              >
                <span />
              </span>
            )}
            <span className="session-cache-text">
              {isMobile ? t("sessionCache.updatingShort") : t("sessionCache.updating")}
            </span>
            {detail && <span className="session-cache-detail">{detail}</span>}
          </>
        )}
        {shown === "done" && (
          <>
            <Check className="session-cache-icon" size={16} strokeWidth={2.2} color="var(--status-success)" aria-hidden="true" />
            <span className="session-cache-text">{t("sessionCache.upToDate")}</span>
          </>
        )}
        {shown === "stale" && (
          <>
            <CloudOff className="session-cache-icon" size={16} strokeWidth={1.8} color="var(--status-warning)" aria-hidden="true" />
            <span className="session-cache-text">{offline}</span>
            <button type="button" className="load-retry-button session-cache-retry ui-focus-ring" onClick={onRetry}>
              {t("chatWindow.retry")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
