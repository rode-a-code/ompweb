"use client";

import { useEffect, useState } from "react";
import { Copy } from "lucide-react";
import { copyText } from "@/lib/clipboard";
import { useI18n } from "@/lib/i18n";
import {
  LOAD_KINDS,
  LOAD_MARKS,
  LOAD_PHASE_KEYS,
  LOAD_ROUTES,
  LOAD_SPANS,
  type LoadMarkSample,
  type LoadPhases,
  type LoadRouteSample,
  type LoadSpanSample,
  type LoadTimingRecord,
} from "@/lib/load-timing";
import { isRecord } from "@/lib/type-guards";
import { toast } from "@/components/ui/toast";

export interface LoadTimingStep {
  label: string;
  ms: number;
}

/** Every timed step of a record (marks, route timings, server spans, navigation phases), longest first. */
export function loadTimingSteps(record: LoadTimingRecord): LoadTimingStep[] {
  const steps: LoadTimingStep[] = [];
  for (const mark of record.marks) steps.push({ label: mark.mark, ms: mark.atMs });
  for (const route of record.routes) {
    steps.push({ label: route.route, ms: route.durationMs });
    if (route.dnsMs !== undefined) steps.push({ label: `${route.route} dns`, ms: route.dnsMs });
    if (route.connectMs !== undefined) steps.push({ label: `${route.route} connect`, ms: route.connectMs });
    if (route.waitMs !== undefined) steps.push({ label: `${route.route} wait`, ms: route.waitMs });
    if (route.downloadMs !== undefined) steps.push({ label: `${route.route} download`, ms: route.downloadMs });
    for (const span of route.server) steps.push({ label: `${route.route} ${span.span}`, ms: span.ms });
  }
  for (const key of LOAD_PHASE_KEYS) {
    const ms = record.phases[key];
    if (ms !== undefined) steps.push({ label: key.replace(/Ms$/, ""), ms });
  }
  return steps.sort((a, b) => b.ms - a.ms || a.label.localeCompare(b.label));
}

function formatMs(ms: number): string {
  return `${Math.round(ms * 10) / 10} ms`;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseSpan(value: unknown): LoadSpanSample | null {
  if (!isRecord(value)) return null;
  const span = LOAD_SPANS.find((known) => known === value.span);
  const ms = finiteNumber(value.ms);
  return span && ms !== undefined ? { span, ms } : null;
}

function parseRoute(value: unknown): LoadRouteSample | null {
  if (!isRecord(value)) return null;
  const route = LOAD_ROUTES.find((known) => known === value.route);
  if (!route) return null;
  const sample: LoadRouteSample = {
    route,
    startMs: finiteNumber(value.startMs) ?? 0,
    durationMs: finiteNumber(value.durationMs) ?? 0,
    server: Array.isArray(value.server) ? value.server.flatMap((item) => {
      const span = parseSpan(item);
      return span ? [span] : [];
    }) : [],
  };
  const dnsMs = finiteNumber(value.dnsMs);
  const connectMs = finiteNumber(value.connectMs);
  const waitMs = finiteNumber(value.waitMs);
  const downloadMs = finiteNumber(value.downloadMs);
  const transferBytes = finiteNumber(value.transferBytes);
  const encodedBytes = finiteNumber(value.encodedBytes);
  const decodedBytes = finiteNumber(value.decodedBytes);
  if (dnsMs !== undefined) sample.dnsMs = dnsMs;
  if (connectMs !== undefined) sample.connectMs = connectMs;
  if (waitMs !== undefined) sample.waitMs = waitMs;
  if (downloadMs !== undefined) sample.downloadMs = downloadMs;
  if (transferBytes !== undefined) sample.transferBytes = transferBytes;
  if (encodedBytes !== undefined) sample.encodedBytes = encodedBytes;
  if (decodedBytes !== undefined) sample.decodedBytes = decodedBytes;
  return sample;
}

function parseMark(value: unknown): LoadMarkSample | null {
  if (!isRecord(value)) return null;
  const mark = LOAD_MARKS.find((known) => known === value.mark);
  const atMs = finiteNumber(value.atMs);
  return mark && atMs !== undefined ? { mark, atMs } : null;
}

function parsePhases(value: unknown): LoadPhases {
  const phases: LoadPhases = {};
  if (!isRecord(value)) return phases;
  for (const key of LOAD_PHASE_KEYS) {
    const ms = finiteNumber(value[key]);
    if (ms !== undefined) phases[key] = ms;
  }
  return phases;
}

function parseRecord(value: unknown): LoadTimingRecord | null {
  if (!isRecord(value)) return null;
  const kind = LOAD_KINDS.find((known) => known === value.kind);
  if (!kind) return null;
  return {
    version: finiteNumber(value.version) ?? 1,
    kind,
    serverAt: finiteNumber(value.serverAt) ?? 0,
    complete: value.complete === true,
    durationMs: finiteNumber(value.durationMs) ?? 0,
    phases: parsePhases(value.phases),
    routes: Array.isArray(value.routes) ? value.routes.flatMap((item) => {
      const route = parseRoute(item);
      return route ? [route] : [];
    }) : [],
    marks: Array.isArray(value.marks) ? value.marks.flatMap((item) => {
      const mark = parseMark(item);
      return mark ? [mark] : [];
    }) : [],
  };
}

type SectionProps = {
  id?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "aria-label"?: string;
};

/** Settings section: the last 10 app loads and session opens, each with its total and its steps sorted by time. */
export function LoadTimingsSection({ ...aria }: SectionProps) {
  const { t } = useI18n();
  const [records, setRecords] = useState<LoadTimingRecord[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/load-timings?limit=10")
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json() as unknown;
      })
      .then((data) => {
        if (cancelled) return;
        const list = isRecord(data) && Array.isArray(data.records) ? data.records : [];
        setRecords(list.flatMap((item) => {
          const record = parseRecord(item);
          return record ? [record] : [];
        }).slice(0, 10));
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const copyAll = async () => {
    if (!records || records.length === 0) return;
    const text = records.map((record) => {
      const kind = t(record.kind === "app" ? "settingsConfig.loadTimingsApp" : "settingsConfig.loadTimingsSession");
      const status = record.complete ? t("settingsConfig.loadTimingsComplete") : t("settingsConfig.loadTimingsIncomplete");
      const lines = [`${kind} — ${formatMs(record.durationMs)} (${status})`];
      for (const step of loadTimingSteps(record)) lines.push(`  ${step.label}: ${formatMs(step.ms)}`);
      return lines.join("\n");
    }).join("\n\n");
    try {
      await copyText(text);
      toast.success(t("settingsConfig.loadTimingsCopied"));
    } catch {
      // Clipboard refused; the list stays on screen.
    }
  };

  return (
    <div
      className="settings-card-block"
      {...aria}
      style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%", minWidth: 0, boxSizing: "border-box" }}
    >
      {records === null && !failed && (
        <span role="status" style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("settingsConfig.loadTimingsLoading")}</span>
      )}
      {failed && (
        <span role="status" style={{ fontSize: 12, color: "var(--status-error)" }}>{t("settingsConfig.loadTimingsLoadFailed")}</span>
      )}
      {records !== null && records.length === 0 && (
        <span role="status" style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("settingsConfig.loadTimingsEmpty")}</span>
      )}
      {records !== null && records.length > 0 && (
        <>
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button
              type="button"
              onClick={() => void copyAll()}
              style={{
                padding: "6px 10px",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-control)",
                background: "transparent",
                color: "var(--text)",
                cursor: "pointer",
                fontSize: 12,
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                maxWidth: "100%",
              }}
            >
              <Copy size={13} aria-hidden="true" /> {t("settingsConfig.loadTimingsCopy")}
            </button>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
            {records.map((record, index) => {
              const kind = t(record.kind === "app" ? "settingsConfig.loadTimingsApp" : "settingsConfig.loadTimingsSession");
              return (
                <div
                  key={`${record.serverAt}-${index}`}
                  style={{
                    minWidth: 0,
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-control)",
                    padding: "6px 8px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                    boxSizing: "border-box",
                  }}
                >
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "2px 8px", minWidth: 0 }}>
                    <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text)", overflowWrap: "anywhere" }}>{kind}</span>
                    <span style={{ fontSize: 12, color: "var(--text)", fontVariantNumeric: "tabular-nums" }}>
                      {t("settingsConfig.loadTimingsTotal", { ms: formatMs(record.durationMs) })}
                    </span>
                    {!record.complete && (
                      <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{t("settingsConfig.loadTimingsIncomplete")}</span>
                    )}
                  </div>
                  <ol style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
                    {loadTimingSteps(record).map((step, stepIndex) => (
                      <li
                        key={`${step.label}-${stepIndex}`}
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          gap: 8,
                          minWidth: 0,
                          fontSize: 11,
                          lineHeight: 1.4,
                          color: "var(--text-muted)",
                        }}
                      >
                        <span style={{ minWidth: 0, overflowWrap: "anywhere", wordBreak: "break-word" }}>{step.label}</span>
                        <span style={{ flexShrink: 0, fontVariantNumeric: "tabular-nums", color: "var(--text)" }}>{formatMs(step.ms)}</span>
                      </li>
                    ))}
                  </ol>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
