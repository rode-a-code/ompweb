"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Server, TriangleAlert } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { HostLoadedSessionsRow, HostResourcesRow } from "@/lib/hosts/hub";
import type { LoadedSession, LoadedSessions } from "@/lib/hosts/link-protocol";
import type { HostResources } from "@/lib/hosts/resource-types";
import type { SessionInfo } from "@/lib/types";
import { useSessionList } from "@/hooks/useSessionList";
import { LOCAL_HOST_ID } from "@/lib/project-ordering";
import { isRecord } from "@/lib/type-guards";
import { usageTone } from "./AppShell-provider-usage";
import { HOST_STATUS_COLOR, hostName } from "./host-status";
import { ConfirmDialog } from "./ui/field";
import { Dialog, DialogContent, DialogTitle } from "./ui/primitives";

const COLLAPSED_STORAGE_KEY = "omp-web:host-resources-collapsed";
const WARN_PERCENT = 90;
/** The daemon reads its process table once per 10 s; asking more often gets the same answer. */
const LOADED_SESSIONS_POLL_MS = 10_000;
const NO_RUNNING: RunningSession[] = [];

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** A session whose run is under way, as the sidebar's live running set has it (never the 10 s poll below): one row of
 * its host's Running group, which opens it as its row in the session list does. */
export interface RunningSession {
  id: string;
  /** As the sidebar's row names it; the workspace folder for a run whose file is not on disk yet. */
  title: string;
  /** Workspace folder name (empty when unknown). */
  workspace: string;
  /** The host's name when the run is not on this machine; null when it is. */
  host: string | null;
  /** A blocking dialog waits for the user. */
  awaitingInput: boolean;
  session: SessionInfo;
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  return days > 0 ? `${days}d ${hours}h ${minutes}m` : hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

function Bar({ percent, tone }: { percent: number; tone: string }) {
  return (
    <span style={{ position: "relative", flex: 1, minWidth: 14, height: 3, borderRadius: 2, background: "var(--border)" }}>
      <span style={{ position: "absolute", inset: 0, width: `${Math.min(100, Math.max(0, percent))}%`, background: tone, borderRadius: 2 }} />
    </span>
  );
}

const percentOf = (used: number, total: number) => total > 0 ? (used / total) * 100 : 0;

export function memoryUsage(r: HostResources): { used: number; total: number } {
  return r.cgroupMemoryLimitBytes !== null && r.cgroupMemoryUsedBytes !== null
    ? { used: r.cgroupMemoryUsedBytes, total: r.cgroupMemoryLimitBytes }
    : { used: r.memoryTotalBytes - r.memoryAvailableBytes, total: r.memoryTotalBytes };
}

export function fullestDisk(r: HostResources): { used: number; total: number } | null {
  let fullest: { used: number; total: number } | null = null;
  for (const disk of r.disks) {
    const used = disk.totalBytes - disk.availableBytes;
    if (!fullest || percentOf(used, disk.totalBytes) > percentOf(fullest.used, fullest.total)) fullest = { used, total: disk.totalBytes };
  }
  return fullest;
}

export function isHostLow(r: HostResources): boolean {
  const memory = memoryUsage(r);
  const disk = fullestDisk(r);
  return percentOf(memory.used, memory.total) >= WARN_PERCENT || (disk !== null && percentOf(disk.used, disk.total) >= WARN_PERCENT);
}

/** Polls `url` every `intervalMs` while `active` and the tab is visible; nothing while either is false. `data` is the
 * last answer `read` accepted (null before one); an answer `read` rejects leaves the state as it was; one that does not
 * arrive within 15 s, or fails, sets `failed`. `reload` asks now (an unload's answer should show at once). */
function usePoll<T>(url: string, active: boolean, intervalMs: number, read: (data: unknown) => T | null): { data: T | null; failed: boolean; reload: () => void } {
  const [state, setState] = useState<{ data: T | null; failed: boolean }>({ data: null, failed: false });
  const loadRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!active) return;
    let timer: number | undefined;
    let controller: AbortController | null = null;
    const load = async () => {
      window.clearTimeout(timer);
      controller?.abort();
      if (document.visibilityState !== "visible") return;
      const current = new AbortController();
      controller = current;
      let timedOut = false;
      const deadline = window.setTimeout(() => { timedOut = true; current.abort(); }, 15_000);
      try {
        const response = await fetch(url, { signal: current.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = read(await response.json());
        if (data !== null) setState({ data, failed: false });
      } catch {
        if (current.signal.aborted && !timedOut) return;
        setState((previous) => ({ ...previous, failed: true }));
      } finally {
        window.clearTimeout(deadline);
      }
      timer = window.setTimeout(() => void load(), intervalMs);
    };
    loadRef.current = () => void load();
    void load();
    const onVisibility = () => void load();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      loadRef.current = () => {};
      window.clearTimeout(timer);
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [url, active, intervalMs, read]);
  // Stable, like the rest of what the section hands its rows: a running frame must not look like a new callback.
  const reload = useCallback(() => loadRef.current(), []);
  return { ...state, reload };
}

const readResources = (data: unknown): HostResourcesRow[] | null => (isRecord(data) && Array.isArray(data.hosts) ? (data.hosts as HostResourcesRow[]) : null);

interface LoadedSessionsAnswer { hosts: HostLoadedSessionsRow[]; serverMemoryBytes: number | null }

const readLoadedSessions = (data: unknown): LoadedSessionsAnswer | null => {
  if (!isRecord(data) || !Array.isArray(data.hosts)) return null;
  return { hosts: data.hosts as HostLoadedSessionsRow[], serverMemoryBytes: typeof data.serverMemoryBytes === "number" ? data.serverMemoryBytes : null };
};

export function useHostResources(intervalMs = 5_000): { hosts: HostResourcesRow[] | null; failed: boolean } {
  const { data, failed } = usePoll("/api/hosts/resources", true, intervalMs, readResources);
  return { hosts: data, failed };
}

/** The hosts' loaded omp sessions and their memory, polled only while `active` (the section is expanded). */
function useLoadedSessions(active: boolean) {
  return usePoll("/api/hosts/sessions", active, LOADED_SESSIONS_POLL_MS, readLoadedSessions);
}

function Meter({ label, used, total }: { label: string; used: number; total: number }) {
  const percent = Math.round(percentOf(used, total));
  const tone = usageTone(percent);
  return (
    <span style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}>
      <span style={{ fontSize: 9, fontWeight: 700, color: "var(--text-dim)", letterSpacing: "0.04em", flexShrink: 0 }}>{label}</span>
      <Bar percent={percent} tone={tone} />
      <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, fontWeight: 700, color: tone, fontVariantNumeric: "tabular-nums", flexShrink: 0, minWidth: 25, textAlign: "right" }}>{percent}%</span>
    </span>
  );
}

function SummaryMeters({ resources, t }: { resources: HostResources; t: Translate }) {
  const memory = memoryUsage(resources);
  const disk = fullestDisk(resources);
  return (
    <span className="host-resources-meters">
      {resources.cpuPercent === null ? <span /> : <Meter label={t("hostResources.cpuShort")} used={resources.cpuPercent} total={100} />}
      <Meter label={t("hostResources.memoryShort")} used={memory.used} total={memory.total} />
      {disk ? <Meter label={t("hostResources.diskShort")} used={disk.used} total={disk.total} /> : <span />}
    </span>
  );
}

function unavailableText(t: Translate, row: HostResourcesRow): string {
  return row.status === "offline" ? t("hostResources.offline") : t("hostResources.notReported");
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="host-resources-row">
      <dt style={{ fontSize: 12, color: "var(--text-muted)" }}>{label}</dt>
      <dd style={{ margin: 0, minWidth: 0, fontSize: 12.5, color: "var(--text)", overflowWrap: "anywhere" }}>{children}</dd>
    </div>
  );
}

function Usage({ used, total, t }: { used: number; total: number; t: Translate }) {
  const percent = percentOf(used, total);
  const tone = usageTone(percent);
  return (
    <span style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={{ fontVariantNumeric: "tabular-nums" }}>
        <span style={{ color: tone, fontWeight: 700 }}>{percent.toFixed(1)}%</span>{" "}
        {t("hostResources.usedOf", { used: formatBytes(used), total: formatBytes(total) })}
      </span>
      <span style={{ display: "flex", height: 6, alignItems: "center" }}><Bar percent={percent} tone={tone} /></span>
    </span>
  );
}

function ResourceDetails({ resources, t }: { resources: HostResources; t: Translate }) {
  const r = resources;
  const swapUsed = r.swapTotalBytes !== null && r.swapFreeBytes !== null ? r.swapTotalBytes - r.swapFreeBytes : null;
  const machineUsed = r.memoryTotalBytes - r.memoryAvailableBytes;
  return (
    <dl style={{ margin: 0, display: "flex", flexDirection: "column", gap: 10 }}>
      <DetailRow label={t("hostResources.cpu")}>
        {r.cpuPercent === null ? t("hostResources.measuring") : (
          <span style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ color: usageTone(r.cpuPercent), fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{r.cpuPercent.toFixed(1)}%</span>
            <span style={{ display: "flex", height: 6, alignItems: "center" }}><Bar percent={r.cpuPercent} tone={usageTone(r.cpuPercent)} /></span>
          </span>
        )}
      </DetailRow>
      <DetailRow label={t("hostResources.processors")}>{t("hostResources.processorsValue", { count: r.cpuCount, model: r.cpuModel || "?" })}</DetailRow>
      {r.loadAverage.length > 0 && (
        <DetailRow label={t("hostResources.loadAverage")}>
          <span style={{ fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}>{r.loadAverage.map((n) => n.toFixed(2)).join("  ")}</span>
        </DetailRow>
      )}
      <DetailRow label={t("hostResources.memory")}><Usage used={machineUsed} total={r.memoryTotalBytes} t={t} /></DetailRow>
      {r.cgroupMemoryLimitBytes !== null && r.cgroupMemoryUsedBytes !== null && (
        <DetailRow label={t("hostResources.containerMemory")}><Usage used={r.cgroupMemoryUsedBytes} total={r.cgroupMemoryLimitBytes} t={t} /></DetailRow>
      )}
      {r.swapTotalBytes !== null && swapUsed !== null && (
        <DetailRow label={t("hostResources.swap")}>
          {r.swapTotalBytes === 0 ? t("hostResources.none") : <Usage used={swapUsed} total={r.swapTotalBytes} t={t} />}
        </DetailRow>
      )}
      {r.disks.length === 0 ? <DetailRow label={t("hostResources.disk")}>{t("hostResources.notReportedShort")}</DetailRow> : r.disks.map((disk) => (
        <DetailRow key={disk.path} label={t("hostResources.diskAt", { path: disk.path })}>
          <Usage used={disk.totalBytes - disk.availableBytes} total={disk.totalBytes} t={t} />
          <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{t("hostResources.free", { free: formatBytes(disk.availableBytes) })}</span>
        </DetailRow>
      ))}
      <DetailRow label={t("hostResources.hostname")}>{r.hostname}</DetailRow>
      <DetailRow label={t("hostResources.system")}>{`${r.platform} ${r.release} (${r.arch})`}</DetailRow>
      <DetailRow label={t("hostResources.uptime")}>{formatUptime(r.uptimeSeconds)}</DetailRow>
    </dl>
  );
}

export function HostResourcesDialog({ hostId, onClose }: { hostId: string; onClose: () => void }) {
  const { t } = useI18n();
  const { hosts, failed } = useHostResources();
  const row = hosts?.find((host) => host.id === hostId) ?? null;
  const name = row ? hostName(t, row) : "";
  const title = t("hostResources.dialogTitle", { host: name });
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent ariaLabel={title} className="host-resources-dialog" style={{ width: 560, maxWidth: "min(94vw, 560px)", maxHeight: "86vh", overflowY: "auto", padding: 22 }}>
        <DialogTitle>{title}</DialogTitle>
        {row && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, fontSize: 12, color: "var(--text-muted)" }}>
            <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: "50%", background: HOST_STATUS_COLOR[row.status] }} />
            {row.resources && row.ageMs !== null ? t("hostResources.updated", { seconds: Math.round(row.ageMs / 1000) }) : unavailableText(t, row)}
          </div>
        )}
        {hosts && failed && <p style={{ margin: "0 0 14px", color: "var(--text-muted)", fontSize: 13 }}>{t("hostResources.loadFailed")}</p>}
        {!hosts ? <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 13 }}>{failed ? t("hostResources.loadFailed") : t("hostResources.loading")}</p>
          : !row ? <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 13 }}>{t("hostResources.unknownHost")}</p>
            : row.resources ? <ResourceDetails resources={row.resources} t={t} /> : null}
      </DialogContent>
    </Dialog>
  );
}

const noteStyle = { fontSize: 10.5, color: "var(--text-dim)", fontVariantNumeric: "tabular-nums" } as const;
const hostSessionsStyle = { display: "flex", flexDirection: "column", gap: 4, padding: "0 6px 6px", minWidth: 0 } as const;
const unloadButtonStyle = { padding: "2px 8px", minHeight: 24, border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "transparent", color: "var(--text)", fontSize: 11, lineHeight: 1.2, flexShrink: 0 } as const;

/** The memory of every omp the host runs that its daemon could read: the loaded sessions' process trees, omp's shared
 * daemon with what it runs, and the omp processes outside both. Null when it could read none; nothing running is zero. */
function ompMemory(loaded: LoadedSessions): number | null {
  const nothing = loaded.sessions.length === 0 && loaded.sharedTools === null && (loaded.otherOmp === null || loaded.otherOmp.count === 0);
  let sum: number | null = nothing ? 0 : null;
  for (const bytes of [...loaded.sessions.map((session) => session.memoryBytes), loaded.sharedTools?.memoryBytes, loaded.otherOmp?.memoryBytes]) {
    if (bytes != null) sum = (sum ?? 0) + bytes;
  }
  return sum;
}

/** A loaded session's state for its row: what it does now, or when the daemon stops it unattended. */
function sessionStateText(t: Translate, session: LoadedSession, now: number): string {
  if (session.adopted) return t("hostResources.sessionInTerminal");
  if (session.state === "busy") return t("hostResources.sessionRunning");
  if (session.state === "starting") return t("hostResources.sessionStarting");
  if (session.unloadAt !== null) return t("hostResources.sessionUnloadsIn", { minutes: Math.max(1, Math.ceil((session.unloadAt - now) / 60_000)) });
  return t("hostResources.sessionInUse");
}

/** The session's title as the sidebar lists it (its name, else the start of its first message), else its working
 * directory's name. */
function sessionTitle(listed: SessionInfo | undefined, session: LoadedSession): string {
  const folder = session.cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || session.cwd;
  return (listed && (listed.name || listed.firstMessage.slice(0, 50))) || folder;
}

/** One host's omp sessions under its meters: the omp memory, the sessions running right now, then the other loaded ones
 * (a row opens its session as the session list does) with their Unload buttons and the omp memory outside them. `row` is
 * null until the daemon's answer; the memory line already stands then, so the rows below it stay where they are. An
 * unload asks first: the background commands stop with the session. */
const HostSessions = memo(function HostSessions({ row, offline, running, t, onUnloaded, onOpenSession }: { row: HostLoadedSessionsRow | null; offline: boolean; running: RunningSession[]; t: Translate; onUnloaded: () => void; onOpenSession: (session: SessionInfo) => void }) {
  const { sessions } = useSessionList();
  const [confirm, setConfirm] = useState<LoadedSession | null>(null);
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loaded = row?.loaded ?? null;
  const runningRows = running.length > 0 ? <RunningSessions running={running} loaded={loaded} t={t} onOpenSession={onOpenSession} /> : null;
  // Offline is said by the host's own row.
  if (offline || row?.status === "offline") return runningRows && <div style={hostSessionsStyle}>{runningRows}</div>;
  if (row === null || (loaded === null && row.problem === null)) return <div style={hostSessionsStyle}><div style={noteStyle}>{t("hostResources.ompMemory")}: …</div>{runningRows}</div>;
  const now = Date.now();
  const runningIds = new Set(running.map((item) => item.id));
  const total = loaded === null ? null : ompMemory(loaded);
  const others = loaded !== null && loaded.otherOmp !== null && loaded.otherOmp.count > 0 ? loaded.otherOmp : null;
  const shared = loaded?.sharedTools ?? null;
  const shown = loaded === null ? [] : loaded.sessions.filter((session) => session.sessionId === null || !runningIds.has(session.sessionId));
  const unload = async (session: LoadedSession) => {
    setPosting(true);
    setError(null);
    try {
      const response = await fetch("/api/hosts/sessions/unload", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hostId: row.id, ch: session.ch }) });
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);
        throw new Error(isRecord(body) && typeof body.error === "string" ? body.error : `HTTP ${response.status}`);
      }
      setConfirm(null);
      onUnloaded();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setPosting(false);
    }
  };
  return (
    <div style={hostSessionsStyle}>
      {loaded === null ? (
        <>
          <div style={noteStyle}>{t(row.problem === "unsupported" ? "hostResources.sessionsUnsupported" : "hostResources.sessionsUnavailable")}</div>
          {runningRows}
        </>
      ) : (
        <>
          <div style={{ display: "flex", flexWrap: "wrap", columnGap: 6, ...noteStyle }}>
            <span>
              {t("hostResources.ompMemory")}: <span style={{ color: "var(--text-muted)", fontWeight: 600 }}>{total === null ? t("hostResources.memoryUnknown") : formatBytes(total)}</span>
            </span>
            {loaded.daemonMemoryBytes !== null && <span>· {t("hostResources.daemonMemory", { memory: formatBytes(loaded.daemonMemoryBytes) })}</span>}
          </div>
          {runningRows}
          {shown.length === 0 && others === null && shared === null ? (loaded.sessions.length === 0 && running.length === 0 ? <div style={noteStyle}>{t("hostResources.noLoadedSessions")}</div> : null) : (
            <ul aria-label={t("hostResources.loadedSessions")} style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 5 }}>
              {shown.map((session) => {
                const listed = session.sessionId === null ? undefined : sessions.find((item) => item.id === session.sessionId && (item.hostId ?? LOCAL_HOST_ID) === row.id);
                const title = sessionTitle(listed, session);
                const summary = (
                  <>
                    <span title={title} style={{ fontSize: 11.5, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "100%" }}>{title}</span>
                    <span style={{ ...noteStyle, fontSize: 10, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "100%" }}>
                      {session.memoryBytes === null ? t("hostResources.memoryUnknown") : formatBytes(session.memoryBytes)} · {sessionStateText(t, session, now)}
                    </span>
                  </>
                );
                return (
                  <li key={session.ch} style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    {listed ? (
                      <button type="button" className="ui-focus-ring host-resources-session" aria-label={t("hostResources.openSession", { session: title })} onClick={() => onOpenSession(listed)}>
                        {summary}
                      </button>
                    ) : <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 1 }}>{summary}</span>}
                    {!session.adopted && (
                      <button
                        type="button"
                        className="ui-focus-ring"
                        disabled={!session.canUnload || posting}
                        aria-label={t("hostResources.unloadAria", { session: title })}
                        style={{ ...unloadButtonStyle, opacity: session.canUnload ? 1 : 0.55, cursor: session.canUnload ? "pointer" : "default" }}
                        onClick={() => { setError(null); setConfirm(session); }}
                      >
                        {t("hostResources.unload")}
                      </button>
                    )}
                  </li>
                );
              })}
              {shared !== null && (
                <li style={noteStyle}>
                  {t("hostResources.ompShared", { memory: shared.memoryBytes === null ? t("hostResources.memoryUnknown") : formatBytes(shared.memoryBytes) })}
                </li>
              )}
              {others !== null && (
                <li style={noteStyle}>
                  {t("hostResources.ompElsewhere", { count: others.count })}{others.memoryBytes !== null ? ` · ${formatBytes(others.memoryBytes)}` : ""}
                </li>
              )}
            </ul>
          )}
        </>
      )}
      {error && <div role="alert" style={{ fontSize: 11, color: "var(--status-error)", overflowWrap: "anywhere" }}>{error}</div>}
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => { if (!open) setConfirm(null); }}
        title={t("hostResources.unloadTitle")}
        description={confirm ? [
          t("hostResources.unloadBody", { memory: confirm.memoryBytes === null ? "—" : formatBytes(confirm.memoryBytes) }),
          confirm.childProcesses > 0 ? t("hostResources.unloadBackground", { count: confirm.childProcesses }) : null,
        ].filter(Boolean).join("\n") : undefined}
        confirmLabel={t("hostResources.unload")}
        danger={confirm !== null && confirm.childProcesses > 0}
        busy={posting}
        onConfirm={() => { if (confirm) void unload(confirm); }}
      />
    </div>
  );
});

/** A host's Running group: its sessions whose run is under way, waiting ones first; a row opens the session as the
 * session list does. Memory comes from the loaded-sessions answer when it has one for the run. */
function RunningSessions({ running, loaded, t, onOpenSession }: { running: RunningSession[]; loaded: LoadedSessions | null; t: Translate; onOpenSession: (session: SessionInfo) => void }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 3, padding: "2px 0 4px", minWidth: 0 }}>
      <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: "0.05em", textTransform: "uppercase", color: "var(--text-dim)" }}>{t("hostResources.running")}</div>
      <ul aria-label={t("hostResources.running")} style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 5 }}>
        {running.map((item) => {
          const memory = loaded?.sessions.find((session) => session.sessionId === item.id)?.memoryBytes ?? null;
          const details = [item.workspace, item.host, memory === null ? null : formatBytes(memory)].filter(Boolean).join(" · ");
          return (
            <li key={item.id} style={{ display: "flex", minWidth: 0 }}>
              <button
                type="button"
                className="ui-focus-ring host-resources-session"
                aria-label={item.awaitingInput ? `${t("hostResources.openSession", { session: item.title })}, ${t("sessionSidebar.awaitingInput")}` : t("hostResources.openSession", { session: item.title })}
                onClick={() => onOpenSession(item.session)}
              >
                <span title={item.title} style={{ fontSize: 11.5, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "100%" }}>{item.title}</span>
                <span style={{ ...noteStyle, fontSize: 10, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "100%" }}>
                  {details && <span>{details}{item.awaitingInput ? " · " : ""}</span>}
                  {item.awaitingInput && <span style={{ color: "var(--accent)", fontWeight: 600 }}>{t("sessionSidebar.awaitingInput")}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The sidebar's Host resources section: a header with the count of sessions running right now (the sidebar's live
 * running set), then per host its meters, its omp memory, its running sessions and its other loaded ones.
 * `running` and `onOpenSession` are stable between changes, so the section's polls and its scroll survive the
 * sidebar's frames. */
export const HostResourcesBar = memo(function HostResourcesBar({ running, onOpenSession }: { running: RunningSession[]; onOpenSession: (session: SessionInfo) => void }) {
  const { t } = useI18n();
  const { hosts, failed } = useHostResources();
  const [open, setOpen] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(true);
  const loaded = useLoadedSessions(!collapsed);
  useEffect(() => {
    try {
      if (window.localStorage.getItem(COLLAPSED_STORAGE_KEY) === "false") setCollapsed(false);
    } catch {
    }
  }, []);
  const low = hosts?.some((row) => row.resources && isHostLow(row.resources)) ?? false;
  const title = t("hostResources.title");
  const waiting = running.some((item) => item.awaitingInput);
  const runningByHost = useMemo(() => {
    const byHost = new Map<string, RunningSession[]>();
    for (const item of running) {
      const host = item.session.hostId ?? LOCAL_HOST_ID;
      const rows = byHost.get(host);
      if (rows) rows.push(item);
      else byHost.set(host, [item]);
    }
    return byHost;
  }, [running]);
  // Runs of a host the resources answer does not name, and every run while that answer failed. None before the first
  // answer: the meters then arrive above them and would push them down.
  const unplaced = hosts || failed ? [...runningByHost].filter(([id]) => !hosts?.some((row) => row.id === id)).flatMap(([, rows]) => rows) : NO_RUNNING;
  return (
    <section aria-label={title} style={{ display: "flex", flexDirection: "column", gap: 2, padding: "8px 8px 6px", borderTop: "1px solid var(--border)", background: "var(--bg-panel)", flexShrink: 0, minHeight: 0, maxHeight: "30vh" }}>
      <button
        type="button"
        className="ui-focus-ring host-resources-toggle"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((value) => {
          try {
            window.localStorage.setItem(COLLAPSED_STORAGE_KEY, String(!value));
          } catch {
          }
          return !value;
        })}
        style={{ display: "flex", alignItems: "center", gap: 7, minHeight: 26, padding: "0 4px", minWidth: 0, background: "none", border: "none", cursor: "pointer", textAlign: "left" }}
      >
        <ChevronRight size={11} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0, color: "var(--text-dim)", transform: collapsed ? "none" : "rotate(90deg)", transition: "transform var(--dur-med) var(--ease-out-warm)" }} />
        <Server size={13} strokeWidth={2} aria-hidden="true" style={{ color: "var(--accent)", flexShrink: 0 }} />
        {/* The title gives way: in a narrow sidebar it truncates, the notes at the right end stay. */}
        <span style={{ flex: "1 1 0", minWidth: 0, fontSize: 11, fontWeight: 700, letterSpacing: "0.05em", textTransform: "uppercase", color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
        {low && <TriangleAlert size={13} strokeWidth={2} aria-label={t("hostResources.lowWarning")} style={{ color: "var(--status-error)", flexShrink: 0 }} />}
        {running.length > 0 && (
          <span data-waiting={waiting || undefined} style={{ flexShrink: 0, whiteSpace: "nowrap", fontSize: 10, fontFamily: "var(--font-mono)", color: waiting ? "var(--accent)" : "var(--text-dim)", fontWeight: 600 }}>
            {t("hostResources.runningCount", { count: running.length })}
          </span>
        )}
        {(!hosts || failed) && <span style={{ flexShrink: 0, whiteSpace: "nowrap", fontSize: 10, fontFamily: "var(--font-mono)", color: "var(--text-dim)", fontWeight: 600 }}>{failed ? t("hostResources.unavailable") : t("hostResources.loading")}</span>}
      </button>
      {(hosts || unplaced.length > 0) && (
        <div className={`accordion-flow${!collapsed ? " is-open" : ""}`} aria-hidden={collapsed} inert={collapsed} style={{ minHeight: 0, flexShrink: 1 }}>
          <div className="accordion-flow-inner" style={{ display: "flex", flexDirection: "column", maxHeight: "calc(30vh - 40px)" }}>
            <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 2, minHeight: 0, overflowY: "auto" }}>
              {hosts?.map((row) => {
                const name = hostName(t, row);
                const sessions = loaded.data?.hosts.find((host) => host.id === row.id)
                  ?? (loaded.failed ? { id: row.id, label: row.label, status: row.status, loaded: null, problem: "failed" as const } : null);
                return (
                  <li key={row.id}>
                    <button
                      type="button"
                      className="ui-focus-ring host-resources-host"
                      aria-label={t("hostResources.openFor", { host: name })}
                      onClick={() => setOpen(row.id)}
                    >
                      <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: "50%", flexShrink: 0, background: HOST_STATUS_COLOR[row.status] }} />
                        <span style={{ fontSize: 11, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
                      </span>
                      {row.resources ? <SummaryMeters resources={row.resources} t={t} />
                        : <span style={{ fontSize: 10.5, color: "var(--text-dim)" }}>{unavailableText(t, row)}</span>}
                    </button>
                    {!collapsed && <HostSessions row={sessions} offline={row.status === "offline"} running={runningByHost.get(row.id) ?? NO_RUNNING} t={t} onUnloaded={loaded.reload} onOpenSession={onOpenSession} />}
                  </li>
                );
              })}
              {!collapsed && unplaced.length > 0 && (
                <li style={hostSessionsStyle}>
                  <RunningSessions running={unplaced} loaded={null} t={t} onOpenSession={onOpenSession} />
                </li>
              )}
            </ul>
            {!collapsed && loaded.data?.serverMemoryBytes != null && (
              <div style={{ ...noteStyle, padding: "2px 6px 4px" }}>{t("hostResources.serverMemory", { memory: formatBytes(loaded.data.serverMemoryBytes) })}</div>
            )}
          </div>
        </div>
      )}
      {open && <HostResourcesDialog hostId={open} onClose={() => setOpen(null)} />}
    </section>
  );
});
