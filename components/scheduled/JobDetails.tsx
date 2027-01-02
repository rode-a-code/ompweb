"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { Check, ChevronRight, Clock, Copy, Ellipsis, Hand, LoaderCircle, Pause, Pencil, Play, SkipForward, Square, Trash2, TriangleAlert } from "lucide-react";
import { postWakeupAction } from "@/components/ChatWindow";
import { projectLabel } from "@/components/AppShell-layout";
import { hostName } from "@/components/host-status";
import type { ModelsResponse } from "@/hooks/useAgentSession-stream";
import type { HostRow } from "@/lib/hosts/hub";
import { LOCAL_HOST_ID } from "@/lib/project-ordering";
import { useI18n } from "@/lib/i18n";
import { readJob, type JobView, type JobWakeup } from "@/lib/jobs/client";
import {
  runMeta, runTitle, scheduleText, stopsAfterText, tellsText, upcomingText, whereText, type JobClock,
} from "@/lib/jobs/format";
import type { JobRun } from "@/lib/jobs/types";

/** How long a second tap is waited for, as in the work panel. */
const ARM_MS = 3_000;
/** Past runs shown before "Show more" adds as many again. */
const RUN_PAGE = 10;

/** One button's possible labels on top of each other, so it keeps the width of the widest. */
function StackedLabel({ labels, shown }: { labels: { text: string; icon?: React.ReactNode }[]; shown: string }) {
  return (
    <span className="scheduled-stacked">
      {labels.map(({ text, icon }) => (
        <span key={text} aria-hidden={text !== shown || undefined} style={text === shown ? undefined : { visibility: "hidden" }}>{icon}{text}</span>
      ))}
    </span>
  );
}

/** True for a while after the first tap of a button that acts on the second one. */
function useArmed(): [boolean, (armed: boolean) => void] {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), ARM_MS);
    return () => window.clearTimeout(timer);
  }, [armed]);
  return [armed, setArmed];
}

function Prompt({ text }: { text: string }) {
  const { t } = useI18n();
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || open) return;
    const measure = () => setClipped(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, open]);
  return (
    <div>
      <p ref={ref} className="scheduled-prompt display-serif" data-open={open || undefined}>{text}</p>
      {(clipped || open) && (
        <button type="button" className="scheduled-link ui-focus-ring" aria-expanded={open} onClick={() => setOpen(!open)}>
          {t(open ? "scheduled.showLess" : "scheduled.showAll")}
        </button>
      )}
    </div>
  );
}

function RunIcon({ run }: { run: JobRun }) {
  if (run.stopped) return <Square size={12} />;
  if (run.state === "failed") return <TriangleAlert size={14} />;
  if (run.state === "skipped") return <SkipForward size={14} />;
  if (run.state === "worked") return run.late ? <Clock size={14} /> : <Check size={14} />;
  return run.state === "running" && run.waiting ? <Hand size={14} /> : <LoaderCircle size={14} className="animate-spin" />;
}

function PastRuns({ runs, failed, clock, onOpenSession }: {
  runs: JobRun[];
  failed: boolean;
  clock: JobClock;
  onOpenSession: (sessionId: string, hostId: string) => void;
}) {
  const { t, tn } = useI18n();
  const [limit, setLimit] = useState(RUN_PAGE);
  return (
    <section className="scheduled-runs" aria-labelledby="scheduled-runs-title">
      <h3 id="scheduled-runs-title">{t("scheduled.pastRuns")}</h3>
      {failed && <p role="alert" className="scheduled-error">{t("scheduled.runsFailed")}</p>}
      {runs.length === 0 ? <p className="scheduled-note">{t("scheduled.noRuns")}</p> : (
        <ul>
          {runs.slice(0, limit).map((run) => {
            const content = (
              <>
                <span className="scheduled-run-icon" data-state={run.stopped ? "stopped" : run.state} aria-hidden="true"><RunIcon run={run} /></span>
                <span className="scheduled-run-text">
                  <span className="scheduled-run-title">{runTitle({ t, tn }, run)}</span>
                  <span className="scheduled-run-meta" data-state={run.stopped ? "stopped" : run.state}>{runMeta({ t, tn }, run, clock)}</span>
                </span>
              </>
            );
            const { sessionId } = run;
            return (
              <li key={run.id}>
                {sessionId ? (
                  <button type="button" className="scheduled-run ui-focus-ring" onClick={() => onOpenSession(sessionId, run.hostId)}>
                    {content}
                    <ChevronRight size={14} aria-hidden="true" />
                  </button>
                ) : <div className="scheduled-run">{content}</div>}
              </li>
            );
          })}
        </ul>
      )}
      {runs.length > limit && (
        <button type="button" className="scheduled-link ui-focus-ring" onClick={() => setLimit(limit + RUN_PAGE)}>{t("scheduled.showMore")}</button>
      )}
    </section>
  );
}

export type JobDetailsAction = "run" | "stop" | "pause" | "resume";

export function JobDetails({ job, back, revision, clock, hosts, models, busy, onEdit, onAction, onDuplicate, onDelete, onOpenSession }: {
  job: JobView;
  /** On a narrow screen, the way back to the list: it heads the view, with "More actions" across from it. */
  back?: React.ReactNode;
  /** Moves on with each reload of the list, and the runs are read again. */
  revision: number;
  clock: JobClock;
  hosts: HostRow[] | null;
  models: ModelsResponse | null;
  busy: boolean;
  onEdit: () => void;
  onAction: (action: JobDetailsAction) => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onOpenSession: (sessionId: string, hostId: string) => void;
}) {
  const { t, tn } = useI18n();
  const [history, setHistory] = useState<{ runs: JobRun[] | null; failed: boolean }>({ runs: null, failed: false });
  const [stopArmed, setStopArmed] = useArmed();

  useEffect(() => {
    let cancelled = false;
    readJob(job.id).then(({ runs }) => {
      if (!cancelled) setHistory({ runs, failed: false });
    }).catch(() => {
      if (!cancelled) setHistory((current) => ({ runs: current.runs, failed: true }));
    });
    return () => {
      cancelled = true;
    };
  }, [job.id, revision]);

  // Until the history is read, the list already carries the newest runs.
  const runs = history.runs ?? [job.activeRun, job.lastRun].filter((run): run is JobRun => run !== null);
  const host = hosts?.find((row) => row.id === job.hostId);
  const running = job.activeRun !== null;
  const modelName = job.model ? models?.models[`${job.model.provider}:${job.model.modelId}`] ?? job.model.modelId : t("scheduled.defaultModel");
  const stopIcon = <Square size={13} aria-hidden="true" />;
  const primaryLabels = [
    { text: t("scheduled.run"), icon: <Play size={13} aria-hidden="true" /> },
    { text: t("scheduled.stop"), icon: stopIcon },
    { text: t("scheduled.stopConfirm"), icon: stopIcon },
  ];
  const primaryLabel = primaryLabels[running ? (stopArmed ? 2 : 1) : 0].text;
  const more = (
    <Menu.Root>
      <Menu.Trigger className={back ? "shell-toolbar-btn ui-focus-ring" : "scheduled-button scheduled-button-icon ui-focus-ring"} aria-label={t("scheduled.more")}>
        <Ellipsis size={back ? 18 : 15} aria-hidden="true" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align="end" style={{ zIndex: 1100 }}>
          <Menu.Popup className="scheduled-menu">
            <Menu.Item className="scheduled-menu-item" onClick={onDuplicate}><Copy size={13} aria-hidden="true" />{t("scheduled.duplicate")}</Menu.Item>
            <Menu.Item className="scheduled-menu-item" data-danger="true" onClick={onDelete}><Trash2 size={13} aria-hidden="true" />{t("scheduled.delete")}</Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );

  return (
    <>
    {back && <div className="scheduled-topbar">{back}{more}</div>}
    <article className="scheduled-card" aria-labelledby="scheduled-job-name">
      <div className="scheduled-card-head">
        <span className="scheduled-eyebrow">{t("scheduled.kind")}</span>
        <div className="scheduled-actions">
          <button type="button" className="scheduled-button ui-focus-ring" onClick={onEdit}><Pencil size={13} aria-hidden="true" />{t("scheduled.edit")}</button>
          <button type="button" className="scheduled-button ui-focus-ring" disabled={busy} onClick={() => onAction(job.paused ? "resume" : "pause")}>
            {job.paused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
            {t(job.paused ? "scheduled.resume" : "scheduled.pause")}
          </button>
          <button
            type="button"
            className="scheduled-button scheduled-button-primary ui-focus-ring"
            disabled={busy}
            aria-label={primaryLabel}
            onClick={() => {
              if (!running) onAction("run");
              else if (!stopArmed) setStopArmed(true);
              else {
                setStopArmed(false);
                onAction("stop");
              }
            }}
          >
            <StackedLabel labels={primaryLabels} shown={primaryLabel} />
          </button>
          {!back && more}
        </div>
      </div>
      <h2 id="scheduled-job-name" className="display-serif scheduled-title-2">{job.name}</h2>
      <Prompt text={job.prompt} />
      <dl className="scheduled-facts">
        <div><dt>{t("scheduled.fact.runs")}</dt><dd>{scheduleText({ t, tn }, job.schedule, job.timeZone, clock)}</dd></div>
        <div>
          <dt>{t("scheduled.where")}</dt>
          <dd>
            {whereText({ t, tn }, job.where)}
            <span className="scheduled-fact-sub" title={job.cwd}>
              {hosts !== null && !host ? t("scheduled.hostGone")
                : `${projectLabel(job.cwd)}${host && host.id !== LOCAL_HOST_ID ? ` · ${hostName(t, host)}` : ""}`}
            </span>
          </dd>
        </div>
        <div><dt>{t("scheduled.tellsLabel")}</dt><dd>{tellsText({ t, tn }, job.tells)}</dd></div>
        <div><dt>{t("scheduled.model")}</dt><dd>{[modelName, job.thinkingLevel].filter(Boolean).join(", ")}</dd></div>
        <div><dt>{t("scheduled.catchUpLabel")}</dt><dd>{t(job.catchUp ? "scheduled.catchUp.run" : "scheduled.catchUp.skip")}</dd></div>
        <div><dt>{t("scheduled.fact.stops")}</dt><dd>{stopsAfterText({ t, tn }, job)}</dd></div>
      </dl>
      <PastRuns runs={runs} failed={history.failed} clock={clock} onOpenSession={onOpenSession} />
    </article>
    </>
  );
}

export function WakeupDetails({ wakeup, paused, clock, hosts, onChanged, onOpenSession }: {
  wakeup: JobWakeup;
  paused: boolean;
  clock: JobClock;
  hosts: HostRow[] | null;
  /** The wake-up was sent or cancelled, or the server refused: the list is read again. */
  onChanged: (error: string | null) => void;
  onOpenSession: (sessionId: string, hostId: string) => void;
}) {
  const { t, tn } = useI18n();
  const [busy, setBusy] = useState(false);
  const [cancelArmed, setCancelArmed] = useArmed();
  const host = hosts?.find((row) => row.id === wakeup.hostId);
  const act = async (action: "now" | "cancel") => {
    setBusy(true);
    const answer = await postWakeupAction(wakeup.sessionId, wakeup.id, action);
    setBusy(false);
    onChanged(answer.ok ? null : answer.error);
  };
  const cancelLabels = [{ text: t("scheduled.cancel") }, { text: t("scheduled.cancelConfirm") }];
  const cancelLabel = cancelLabels[cancelArmed ? 1 : 0].text;

  return (
    <article className="scheduled-card" aria-labelledby="scheduled-job-name">
      <div className="scheduled-card-head">
        <span className="scheduled-eyebrow">{t("scheduled.wake.kind")}</span>
        <div className="scheduled-actions">
          <button type="button" className="scheduled-button scheduled-button-primary ui-focus-ring" disabled={busy} onClick={() => void act("now")}>
            <Play size={13} aria-hidden="true" />{t("scheduled.wake.now")}
          </button>
          <button
            type="button"
            className="scheduled-button ui-focus-ring"
            disabled={busy}
            aria-label={cancelLabel}
            onClick={() => {
              if (!cancelArmed) setCancelArmed(true);
              else {
                setCancelArmed(false);
                void act("cancel");
              }
            }}
          >
            <StackedLabel labels={cancelLabels} shown={cancelLabel} />
          </button>
          <button type="button" className="scheduled-button ui-focus-ring" onClick={() => onOpenSession(wakeup.sessionId, wakeup.hostId)}>
            {t("scheduled.wake.openSession")}
          </button>
        </div>
      </div>
      <h2 id="scheduled-job-name" className="display-serif scheduled-title-2">{wakeup.sessionName ?? t("scheduled.unnamedSession")}</h2>
      <Prompt text={wakeup.note} />
      <dl className="scheduled-facts">
        <div>
          <dt>{t("scheduled.fact.runs")}</dt>
          <dd>{paused ? t("scheduled.wake.paused") : upcomingText({ t, tn }, wakeup.dueAt, clock)}</dd>
        </div>
        <div>
          <dt>{t("scheduled.where")}</dt>
          <dd>
            {t("scheduled.wake.where")}
            {host && host.id !== LOCAL_HOST_ID && <span className="scheduled-fact-sub">{hostName(t, host)}</span>}
          </dd>
        </div>
      </dl>
    </article>
  );
}
