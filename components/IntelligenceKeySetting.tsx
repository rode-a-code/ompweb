"use client";

import { useEffect, useRef, useState } from "react";
import type { IntelligenceKeyStatus } from "@/lib/model-intelligence";
import { isRecord } from "@/lib/type-guards";
import { useI18n } from "@/lib/i18n";
import { toast } from "@/components/ui/toast";

const KEY_URL = "/api/models/intelligence-key";
const KEY_PAGE = "https://artificialanalysis.ai/api-key-management-redirect";
/** How long after a save that is still loading to look at the status once more. */
const RECHECK_MS = 10_000;

/** The server's answer about its key, or null when it is not the shape this page reads. */
function readStatus(data: unknown): IntelligenceKeyStatus | null {
  if (!isRecord(data) || typeof data.keySet !== "boolean") return null;
  const source = data.source === "env" || data.source === "settings" ? data.source : null;
  if (data.keySet !== (source !== null)) return null;
  return { keySet: data.keySet, source, scores: data.scores === true };
}

/** What the score fetch after a save ended in (`refresh` of the PUT answer). */
type SaveOutcome =
  | { state: "ok"; models: number }
  | { state: "rejected" }
  | { state: "failed" }
  | { state: "loading" };

function readOutcome(data: unknown): SaveOutcome {
  const refresh = isRecord(data) && isRecord(data.refresh) ? data.refresh : null;
  const state = refresh?.state;
  if (state === "ok") return { state: "ok", models: typeof refresh?.models === "number" ? refresh.models : 0 };
  if (state === "rejected" || state === "failed" || state === "loading") return { state };
  return { state: "failed" };
}

async function fetchStatus(): Promise<IntelligenceKeyStatus | null> {
  try {
    const res = await fetch(KEY_URL);
    return res.ok ? readStatus(await res.json()) : null;
  } catch {
    return null;
  }
}

/**
 * The Artificial Analysis API key (Settings → AI Model Defaults). Saved on
 * this server and never sent back: the page only learns whether one is set
 * and where it comes from. `AA_API_KEY` in the server's environment wins over
 * a saved key, so the field is locked while it is set. A save waits for the
 * score fetch (up to 8 s) and reports what became of it.
 */
export function IntelligenceKeySetting({ onSaved }: { onSaved: () => void }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<IntelligenceKeyStatus | null>(null);
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState<"save" | "remove" | null>(null);
  const recheckTimer = useRef<number | null>(null);

  useEffect(() => {
    let alive = true;
    void fetchStatus().then((next) => {
      if (alive && next) setStatus(next);
    });
    return () => {
      alive = false;
      window.clearTimeout(recheckTimer.current ?? undefined);
    };
  }, []);

  /** Looks at the status once more; a score fetch still running after a save should be done by then. */
  const scheduleRecheck = () => {
    if (recheckTimer.current !== null) return;
    recheckTimer.current = window.setTimeout(() => {
      recheckTimer.current = null;
      void fetchStatus().then((next) => {
        if (!next) return;
        setStatus(next);
        if (next.scores) onSaved();
      });
    }, RECHECK_MS);
  };

  const save = async (nextKey: string, action: "save" | "remove") => {
    setSaving(action);
    try {
      const res = await fetch(KEY_URL, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: nextKey }),
      });
      const data: unknown = await res.json().catch(() => null);
      const next = res.ok ? readStatus(data) : null;
      if (!next) {
        throw new Error(isRecord(data) && typeof data.error === "string" ? data.error : `HTTP ${res.status}`);
      }
      setStatus(next);
      setKey("");
      if (action === "remove") {
        toast.success(t("settingsConfig.aaKeyRemoved"));
        onSaved();
        return;
      }
      const outcome = readOutcome(data);
      if (outcome.state === "ok") {
        toast.success(t("settingsConfig.aaKeySaved"), t("settingsConfig.aaKeyLoadedCount", { count: outcome.models }));
        onSaved();
      } else if (outcome.state === "rejected") {
        toast.error(t("settingsConfig.aaKeyRejected"));
      } else if (outcome.state === "failed") {
        toast.error(t("settingsConfig.aaKeyFetchFailed"));
      } else {
        toast.success(t("settingsConfig.aaKeySaved"), t("settingsConfig.aaKeyLoading"));
        scheduleRecheck();
      }
    } catch (error) {
      toast.error(t("settingsConfig.aaKeySaveFailed"), error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(null);
    }
  };

  const fromEnv = status?.source === "env";
  const saved = status?.source === "settings";
  const busy = saving !== null;
  const locked = !status || fromEnv || busy;
  const statusText = !status
    ? null
    : fromEnv
      ? t("settingsConfig.aaKeyStatusEnv")
      : saved
        ? t(status.scores ? "settingsConfig.aaKeyStatusScores" : "settingsConfig.aaKeyStatusSaved")
        : t("settingsConfig.aaKeyStatusNone");

  return (
    <div className="settings-card-block" style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%", minWidth: 0 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <input
          type="password"
          value={key}
          onChange={(event) => setKey(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && key.trim() && !locked) void save(key.trim(), "save");
          }}
          spellCheck={false}
          autoComplete="off"
          disabled={locked}
          placeholder={fromEnv ? "••••••••" : t("settingsConfig.aaKeyPlaceholder")}
          aria-label={t("settingsConfig.aaKey")}
          aria-describedby="aa-key-status"
          style={{
            flex: "1 1 200px",
            minWidth: 0,
            padding: "7px 9px",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-control)",
            background: "var(--bg)",
            color: "var(--text)",
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            outline: "none",
          }}
        />
        <button
          type="button"
          onClick={() => void save(key.trim(), "save")}
          disabled={locked || !key.trim()}
          style={{
            padding: "6px 14px",
            border: "1px solid var(--accent-strong)",
            borderRadius: "var(--radius-control)",
            background: "var(--accent-strong)",
            color: "var(--on-accent)",
            cursor: locked || !key.trim() ? "not-allowed" : "pointer",
            fontSize: 12,
            fontWeight: 600,
            opacity: locked || !key.trim() ? 0.6 : 1,
          }}
        >
          {saving === "save" ? t("settingsConfig.aaKeySaving") : t("settingsConfig.aaKeySave")}
        </button>
        {saved && (
          <button
            type="button"
            className="settings-back ui-focus-ring"
            onClick={() => void save("", "remove")}
            disabled={busy}
            style={{ cursor: busy ? "not-allowed" : "pointer", opacity: busy ? 0.6 : 1 }}
          >
            {saving === "remove" ? t("settingsConfig.aaKeySaving") : t("settingsConfig.aaKeyRemove")}
          </button>
        )}
      </div>
      <p id="aa-key-status" style={{ margin: 0, fontSize: 11, color: "var(--text-dim)", lineHeight: 1.45 }}>
        {statusText}
        {!fromEnv && (
          <>
            {" "}
            <a href={KEY_PAGE} target="_blank" rel="noopener noreferrer" style={{ color: "inherit", textDecoration: "underline" }}>
              {t("settingsConfig.aaKeyGet")}
            </a>
          </>
        )}
      </p>
    </div>
  );
}
