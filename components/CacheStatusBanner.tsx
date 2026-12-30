"use client";

import { useI18n } from "@/lib/i18n";
import { SessionLoadProgressText } from "./SessionLoadProgressText";
import type { SessionCacheState } from "@/hooks/useAgentSession";

interface CacheStatusBannerProps {
  state: SessionCacheState;
  /** When the copy on screen was last confirmed by the server. */
  cachedAt: number | null;
  onRetry: () => void;
  /** Horizontal inset, so the bar lines up with the transcript column. */
  inset: number;
  /** One short line (phone with the keyboard up): the transcript keeps the room. */
  compact?: boolean;
}

/**
 * What a saved copy of the transcript says about itself: "updating" while the
 * server's answer is on its way, a read-only "offline" bar once it could not be
 * reached. Nothing renders for a transcript the server has answered. The
 * short-lived "updating" lies over the transcript's top edge: a line of its own
 * would move the chat when it comes and when it goes.
 */
export function CacheStatusBanner({ state, cachedAt, onRetry, inset, compact = false }: CacheStatusBannerProps) {
  const { t, locale } = useI18n();
  if (state === "live") return null;
  if (state === "cached") {
    return (
      <div style={{ position: "relative", zIndex: 37, flexShrink: 0, height: 0 }}>
        <div
          role="status"
          data-cache-state="cached"
          className="session-cache-note"
          style={{ position: "absolute", top: 4, left: inset, maxWidth: `calc(100% - ${2 * inset}px)`, padding: compact ? "1px 8px" : "2px 8px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "linear-gradient(var(--bg-subtle), var(--bg-subtle)), var(--bg)", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.4, pointerEvents: "none" }}
        >
          {t("sessionCache.updating")}<SessionLoadProgressText separator=" · " />
        </div>
      </div>
    );
  }
  const time = cachedAt === null ? "" : new Date(cachedAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
  const message = t("sessionCache.offline", { time });
  return (
    <div
      role="status"
      data-cache-state="stale"
      style={{ flexShrink: 0, margin: `0 ${inset}px ${compact ? 4 : 8}px`, fontSize: 12, lineHeight: 1.4, display: "flex", alignItems: "center", justifyContent: "space-between", gap: compact ? 8 : 12, padding: compact ? "3px 8px" : "7px 10px", border: "1px solid color-mix(in srgb, var(--status-warning) 40%, var(--border))", borderRadius: "var(--radius-control)", background: "color-mix(in srgb, var(--status-warning) 8%, var(--bg))", color: "var(--text)" }}
    >
      <span style={compact ? { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } : undefined} title={compact ? message : undefined}>{message}</span>
      <button type="button" className="load-retry-button" onClick={onRetry} style={{ flexShrink: 0, padding: compact ? "1px 8px" : "4px 8px", fontSize: compact ? 12 : undefined, border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer" }}>
        {t("chatWindow.retry")}
      </button>
    </div>
  );
}
