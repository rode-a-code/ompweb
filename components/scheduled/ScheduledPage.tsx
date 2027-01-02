"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Menu, Plus, Search, TriangleAlert } from "lucide-react";
import { projectLabel } from "@/components/AppShell-layout";
import { hostName } from "@/components/host-status";
import { ConfirmDialog } from "@/components/ui/field";
import { toast } from "@/components/ui/toast";
import type { ModelsResponse } from "@/hooks/useAgentSession-stream";
import { openEventStream } from "@/lib/event-stream";
import type { HostRow } from "@/lib/hosts/hub";
import { useI18n } from "@/lib/i18n";
import { deleteJob, jobAction, listJobs, markScheduledSeen, type JobsOverview, type JobView, type JobWakeup } from "@/lib/jobs/client";
import {
  compareRows, jobFormatters, lastRunText, nextText, rowMeta, upcomingText, type JobClock, type SortableRow,
} from "@/lib/jobs/format";
import { useLock } from "@/lib/lock-store";
import { LOCAL_HOST_ID } from "@/lib/project-ordering";
import type { ManagedProject } from "@/lib/types";
import { JobDetails, WakeupDetails, type JobDetailsAction } from "./JobDetails";
import { JobForm, jobValues, newJobValues, workspaceKey, type JobFormValues, type WorkspaceOption } from "./JobForm";

/** The main width from which the list and the details stand side by side. */
const WIDE_MIN_PX = 900;
const REFRESH_MS = 30_000;
const RUNNING_DEBOUNCE_MS = 500;

/** What AppShell's back, Escape and navigation ask of the page. */
export interface ScheduledController {
  /** One step back inside the page; false when there is none left, so the page itself closes. */
  back: () => boolean;
  /** Before leaving the page: an unsaved form asks first and runs `proceed` once discarded (true). */
  guard: (proceed: () => void) => boolean;
}

export interface ScheduledPageProps {
  /** A job id or `wake:<id>`; null for the list (the first row, when both panes show). */
  selected: string | null;
  onSelect: (id: string | null) => void;
  onClose: () => void;
  controllerRef: React.RefObject<ScheduledController | null>;
  onOpenSession: (sessionId: string, hostId: string) => void;
  projects: readonly ManagedProject[];
  currentWorkspace: { hostId: string; cwd: string } | null;
  hosts: HostRow[] | null;
  isMobile: boolean;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
}

type Row = SortableRow & {
  id: string;
  meta: string;
  next: string;
  last: { text: string; failed: boolean };
} & ({ job: JobView; wakeup?: undefined } | { job?: undefined; wakeup: JobWakeup });

interface FormState {
  key: number;
  job: JobView | null;
  initial: JobFormValues;
}

const EXAMPLES: { id: "brief" | "watch" | "weekly"; values: Partial<JobFormValues> }[] = [
  { id: "brief", values: { when: "daily", time: "08:00" } },
  { id: "watch", values: { when: "every", every: "6", everyUnit: "hours", tells: "changed" } },
  { id: "weekly", values: { when: "days", days: [0], time: "20:00" } },
];

/** Locking and unlocking change what the page may show: it starts over, empty. */
export function ScheduledPage(props: ScheduledPageProps) {
  const { epoch } = useLock();
  return <Scheduled key={epoch} {...props} />;
}

function Scheduled({ selected, onSelect, onClose, controllerRef, onOpenSession, projects, currentWorkspace, hosts, isMobile, sidebarOpen, onToggleSidebar }: ScheduledPageProps) {
  const { t, tn, locale } = useI18n();
  const rootRef = useRef<HTMLElement>(null);
  const [wide, setWide] = useState(false);
  const [overview, setOverview] = useState<JobsOverview | null>(null);
  /** Counts the loads that succeeded. */
  const [revision, setRevision] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [models, setModels] = useState<ModelsResponse | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [leaving, setLeaving] = useState<{ proceed: () => void } | null>(null);
  const [deleting, setDeleting] = useState<JobView | null>(null);
  const [busy, setBusy] = useState(false);
  /** The row shown beside the list while none is chosen; kept, so a re-sort does not change what is read. */
  const [defaultId, setDefaultId] = useState<string | null>(null);
  const dirtyRef = useRef(false);
  const loadRef = useRef(0);
  const formKeyRef = useRef(0);
  const sessionsRef = useRef(new Set<string>());

  const reload = useCallback(async () => {
    const load = ++loadRef.current;
    try {
      const next = await listJobs();
      if (load !== loadRef.current) return;
      sessionsRef.current = new Set([
        ...next.jobs.flatMap((job) => [job.activeRun?.sessionId, job.lastRun?.sessionId, job.sameSessionId]),
        ...next.wakeups.map((wakeup) => wakeup.sessionId),
      ].filter((id): id is string => Boolean(id)));
      setOverview(next);
      setRevision((current) => current + 1);
      setLoadFailed(false);
      setNow(Date.now());
      markScheduledSeen(next.now);
    } catch {
      if (load === loadRef.current) setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void reload();
    let timer: number | undefined;
    let wasRunning = false;
    const source = openEventStream({ kind: "running" });
    source.onmessage = (event) => {
      const frame = JSON.parse(event.data) as { type?: string; runningSessionIds?: string[]; sessionIds?: string[]; refreshSessionList?: boolean };
      const named = (frame.type === "running" ? frame.runningSessionIds : frame.sessionIds)?.some((id) => sessionsRef.current.has(id)) ?? false;
      // A run's end shows as its session leaving the running ones.
      const ended = frame.type === "running" && wasRunning && !named;
      if (frame.type === "running") wasRunning = named;
      if (!named && !ended && !frame.refreshSessionList) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void reload(), RUNNING_DEBOUNCE_MS);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void reload();
    };
    document.addEventListener("visibilitychange", onVisible);
    const interval = window.setInterval(onVisible, REFRESH_MS);
    const minute = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(interval);
      window.clearInterval(minute);
      document.removeEventListener("visibilitychange", onVisible);
      source.close();
    };
  }, [reload]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/models", { cache: "no-store" }).then(async (response) => {
      if (!response.ok) return;
      const data = await response.json() as ModelsResponse;
      if (!cancelled) setModels(data);
    }).catch(() => {
      // Without names the ids stand in, and the form offers the default model.
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useLayoutEffect(() => {
    const root = rootRef.current!;
    const measure = () => setWide(root.clientWidth >= WIDE_MIN_PX);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    // Escape and the sidebar's close belong to the page from now on.
    root.focus({ preventScroll: true });
    return () => observer.disconnect();
  }, []);

  const fmt = useMemo(() => jobFormatters(locale), [locale]);
  const clock: JobClock = { now, zone: Intl.DateTimeFormat().resolvedOptions().timeZone, fmt };

  const rows: Row[] = [];
  if (overview) {
    for (const job of overview.jobs) {
      const hostMissing = hosts !== null && !hosts.some((host) => host.id === job.hostId);
      rows.push({
        id: job.id,
        job,
        name: job.name,
        meta: rowMeta({ t, tn }, job, clock),
        next: nextText({ t, tn }, job, job.activeRun, hostMissing, clock),
        last: lastRunText({ t, tn }, job.lastRun),
        running: job.activeRun !== null,
        idle: job.paused || job.nextAt === null,
        nextAt: job.nextAt,
      });
    }
    for (const wakeup of overview.wakeups) {
      rows.push({
        id: `wake:${wakeup.id}`,
        wakeup,
        name: wakeup.sessionName ?? t("scheduled.unnamedSession"),
        meta: t("scheduled.wake.meta"),
        next: overview.wakeupsPaused ? t("scheduled.wake.paused")
          : wakeup.dueAt <= now ? t("scheduled.dueNow") : t("scheduled.next", { when: upcomingText({ t, tn }, wakeup.dueAt, clock) }),
        last: { text: t("scheduled.notRun"), failed: false },
        running: false,
        idle: overview.wakeupsPaused,
        nextAt: wakeup.dueAt,
      });
    }
    rows.sort(compareRows);
  }

  if (wide && rows.length > 0 && !rows.some((row) => row.id === defaultId)) setDefaultId(rows[0].id);
  const shownId = selected ?? (wide ? defaultId : null);
  const shown = rows.find((row) => row.id === shownId) ?? (wide ? rows.find((row) => row.id === defaultId) : undefined);
  const view = form ? "form" : shown ? "details" : "list";

  const guard = (proceed: () => void) => {
    if (form && dirtyRef.current) {
      setLeaving({ proceed });
      return true;
    }
    setForm(null);
    return false;
  };
  const leaveForm = (action: () => void) => {
    if (!guard(action)) action();
  };
  const back = () => {
    if (leaving) setLeaving(null);
    else if (deleting) setDeleting(null);
    else if (form) leaveForm(() => {});
    else if (!wide && shown) onSelect(null);
    else return false;
    return true;
  };

  const backRef = useRef(back);
  backRef.current = back;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useLayoutEffect(() => {
    controllerRef.current = { back, guard };
    return () => {
      controllerRef.current = null;
    };
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const target = event.target instanceof Element ? event.target : null;
      // An open dialog, menu or list takes its own Escape; a field outside the page keeps it too.
      if (target?.closest("dialog, [role='dialog'], [role='menu'], [role='listbox']")) return;
      if (target?.matches("input, textarea") && !rootRef.current?.contains(target)) return;
      event.preventDefault();
      if (!backRef.current()) closeRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const openForm = (job: JobView | null, initial: JobFormValues) => {
    leaveForm(() => setForm({ key: ++formKeyRef.current, job, initial }));
  };
  const newValues = () => {
    const first = projects.find((project) => !project.poolId);
    const workspace = currentWorkspace ? workspaceKey(currentWorkspace.hostId, currentWorkspace.cwd)
      : first ? workspaceKey(first.hostId ?? LOCAL_HOST_ID, first.path) : "";
    return newJobValues(workspace, clock.zone, Date.now());
  };

  const act = async (job: JobView, action: JobDetailsAction) => {
    setBusy(true);
    try {
      await jobAction(job.id, action);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
    await reload();
    setBusy(false);
  };
  const remove = async (job: JobView) => {
    setBusy(true);
    try {
      await deleteJob(job.id);
      if (selected === job.id) onSelect(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
    setDeleting(null);
    await reload();
    setBusy(false);
  };

  const workspaceOptions = (chosen: string): WorkspaceOption[] => {
    const label = (hostId: string, name: string) => {
      const host = hosts && hosts.length > 1 ? hosts.find((row) => row.id === hostId) : undefined;
      return host ? t("hosts.projectOnNode", { name, node: hostName(t, host) }) : name;
    };
    const options = projects.filter((project) => !project.poolId).map((project) => {
      const hostId = project.hostId ?? LOCAL_HOST_ID;
      return { value: workspaceKey(hostId, project.path), label: label(hostId, project.alias ?? projectLabel(project.path)) };
    });
    if (chosen && !options.some((option) => option.value === chosen)) {
      const [hostId, cwd] = JSON.parse(chosen) as [string, string];
      options.push({ value: chosen, label: label(hostId, projectLabel(cwd)) });
    }
    return options;
  };

  const menuButton = (isMobile || !sidebarOpen) && (
    <button type="button" className="shell-toolbar-btn scheduled-menu-button ui-focus-ring" aria-label={t("scheduled.showSidebar")} onClick={onToggleSidebar}>
      <Menu size={18} aria-hidden="true" />
    </button>
  );
  const empty = overview !== null && rows.length === 0;
  const backButton = wide ? undefined : (
    <button type="button" className="shell-toolbar-btn ui-focus-ring" aria-label={t("scheduled.back")} onClick={() => back()}>
      <ArrowLeft size={18} aria-hidden="true" />
    </button>
  );

  return (
    <section ref={rootRef} className="scheduled-page" tabIndex={-1} aria-labelledby="scheduled-title" data-wide={wide || undefined} data-view={view} data-empty={empty || undefined}>
      {(wide || view === "list") && (
        <div className="scheduled-list-pane">
          <header className="scheduled-header">
            <div className="scheduled-header-side">{menuButton}</div>
            <div className="scheduled-heading">
              <h1 id="scheduled-title" className="display-serif">{t("scheduled.title")}</h1>
              <p>{t("scheduled.subtitle")}</p>
            </div>
            <div className="scheduled-header-side">
              {isMobile && (
                <button type="button" className="shell-toolbar-btn ui-focus-ring" aria-label={t("scheduled.search")} onClick={() => window.dispatchEvent(new Event("omp:open-command-palette"))}>
                  <Search size={17} aria-hidden="true" />
                </button>
              )}
              <button type="button" className="scheduled-button scheduled-new ui-focus-ring" onClick={() => openForm(null, newValues())}>
                <Plus size={14} aria-hidden="true" />
                <span>{t("scheduled.newJob")}</span>
              </button>
            </div>
          </header>
          <div className="scheduled-list-scroll">
            {overview === null ? (
              loadFailed ? null : (
                <ul className="scheduled-rows" aria-busy="true" aria-label={t("scheduled.loading")}>
                  {[0, 1, 2].map((index) => <li key={index}><div className="scheduled-row scheduled-row-skeleton" /></li>)}
                </ul>
              )
            ) : empty ? (
              <div className="scheduled-empty">
                <p>{t("scheduled.empty")}</p>
                <button type="button" className="scheduled-button scheduled-button-primary ui-focus-ring" onClick={() => openForm(null, newValues())}>
                  <Plus size={14} aria-hidden="true" />{t("scheduled.newJob")}
                </button>
                <ul aria-label={t("scheduled.examples")}>
                  {EXAMPLES.map(({ id, values }) => (
                    <li key={id}>
                      <button
                        type="button"
                        className="scheduled-example ui-focus-ring"
                        onClick={() => openForm(null, { ...newValues(), ...values, name: t(`scheduled.example.${id}.name`), prompt: t(`scheduled.example.${id}.prompt`) })}
                      >
                        <span className="display-serif">{t(`scheduled.example.${id}.name`)}</span>
                        <span>{t(`scheduled.example.${id}.prompt`)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <ul className="scheduled-rows">
                {rows.map((row) => (
                  <li key={row.id}>
                    <button
                      type="button"
                      className="scheduled-row ui-focus-ring"
                      aria-current={wide && !form && row.id === shown?.id ? "true" : undefined}
                      data-idle={row.idle && !row.running ? "true" : undefined}
                      onClick={() => leaveForm(() => onSelect(row.id))}
                    >
                      <span className="scheduled-row-name display-serif">{row.name}</span>
                      <span className="scheduled-row-next">{row.next}</span>
                      <span className="scheduled-row-meta">{row.meta}</span>
                      <span className="scheduled-row-last" data-failed={row.last.failed || undefined}>
                        {row.last.failed && <TriangleAlert size={12} aria-hidden="true" />}
                        {row.last.text}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {loadFailed && (
            <div className="scheduled-load-failed" role="alert">
              <span>{t("scheduled.loadFailed")}</span>
              <button type="button" className="scheduled-button ui-focus-ring" onClick={() => void reload()}>{t("scheduled.retry")}</button>
            </div>
          )}
        </div>
      )}
      {(wide ? !empty || form !== null : view !== "list") && (
        <div className="scheduled-detail-pane">
          {backButton && (form || !shown?.job) && <div className="scheduled-topbar">{backButton}</div>}
          {form ? (
            <JobForm
              key={form.key}
              initial={form.initial}
              job={form.job}
              workspaces={workspaceOptions(form.initial.workspace)}
              models={models}
              clock={clock}
              onDirtyChange={(dirty) => { dirtyRef.current = dirty; }}
              onCancel={() => leaveForm(() => {})}
              onSaved={async (job) => {
                dirtyRef.current = false;
                await reload();
                setForm(null);
                onSelect(job.id);
              }}
            />
          ) : shown?.job ? (
            <JobDetails
              key={shown.id}
              job={shown.job}
              back={backButton}
              revision={revision}
              clock={clock}
              hosts={hosts}
              models={models}
              busy={busy}
              onEdit={() => openForm(shown.job, jobValues(shown.job, Date.now()))}
              onAction={(action) => void act(shown.job, action)}
              onDuplicate={() => {
                const initial = jobValues(shown.job, Date.now());
                openForm(null, { ...initial, name: t("scheduled.copyName", { name: shown.job.name }) });
              }}
              onDelete={() => setDeleting(shown.job)}
              onOpenSession={onOpenSession}
            />
          ) : shown?.wakeup ? (
            <WakeupDetails
              key={shown.id}
              wakeup={shown.wakeup}
              paused={Boolean(overview?.wakeupsPaused)}
              clock={clock}
              hosts={hosts}
              onChanged={(error) => {
                if (error) toast.error(error);
                void reload();
              }}
              onOpenSession={onOpenSession}
            />
          ) : null}
        </div>
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => { if (!open) setDeleting(null); }}
        title={t("scheduled.deleteTitle", { name: deleting?.name ?? "" })}
        description={t("scheduled.deleteBody")}
        confirmLabel={t("scheduled.delete")}
        cancelLabel={t("scheduled.cancel")}
        danger
        busy={busy}
        onConfirm={() => { if (deleting) void remove(deleting); }}
      />
      <ConfirmDialog
        open={leaving !== null}
        onOpenChange={(open) => { if (!open) setLeaving(null); }}
        title={t("scheduled.leaveTitle")}
        description={t("scheduled.leaveBody")}
        confirmLabel={t("scheduled.discard")}
        cancelLabel={t("scheduled.keepEditing")}
        danger
        onConfirm={() => {
          const proceed = leaving?.proceed;
          dirtyRef.current = false;
          setLeaving(null);
          setForm(null);
          proceed?.();
        }}
      />
    </section>
  );
}
