"use client";

import { useEffect, useRef, useState } from "react";
import { ThemedSelect } from "@/components/ui/primitives";
import { Field, TextInput } from "@/components/ui/field";
import { ToggleSwitch } from "@/components/ui/ToggleSwitch";
import type { ModelsResponse } from "@/hooks/useAgentSession-stream";
import { useI18n } from "@/lib/i18n";
import { createJob, JobApiError, updateJob } from "@/lib/jobs/client";
import { upcomingText, zonedDateTime, zonedInstant, type JobClock } from "@/lib/jobs/format";
import { parseJobInput } from "@/lib/jobs/input";
import { nextRunAt } from "@/lib/jobs/schedule";
import {
  DEFAULT_MAX_COST, DEFAULT_MAX_MINUTES, MAX_EVERY_MINUTES, MAX_JOB_NAME, MAX_JOB_PROMPT, MIN_EVERY_MINUTES,
  type Job, type JobSchedule,
} from "@/lib/jobs/types";
import { selectableThinkingLevels } from "@/lib/thinking-levels";

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
/** The day buttons start the week on Monday. */
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
const WHEN = ["daily", "days", "every", "once"] as const;

export interface JobFormValues {
  name: string;
  prompt: string;
  when: (typeof WHEN)[number];
  time: string;
  days: number[];
  every: string;
  everyUnit: "minutes" | "hours";
  date: string;
  /** The zone the wall times above are meant in. */
  timeZone: string;
  where: Job["where"];
  /** {@link workspaceKey}; "" while none is chosen. */
  workspace: string;
  /** `provider:modelId`; "" for the default model. */
  model: string;
  thinking: string;
  tells: Job["tells"];
  catchUp: boolean;
  limitMinutes: boolean;
  minutes: string;
  limitCost: boolean;
  cost: string;
}

export interface WorkspaceOption {
  value: string;
  label: string;
}

export function workspaceKey(hostId: string, cwd: string): string {
  return JSON.stringify([hostId, cwd]);
}

export function newJobValues(workspace: string, timeZone: string, now: number): JobFormValues {
  return {
    name: "", prompt: "", when: "daily", time: "08:00", days: [1], every: "6", everyUnit: "hours",
    date: zonedDateTime(now + 86_400_000, timeZone).date, timeZone, where: "new", workspace, model: "", thinking: "",
    tells: "always", catchUp: true,
    limitMinutes: true, minutes: String(DEFAULT_MAX_MINUTES), limitCost: true, cost: DEFAULT_MAX_COST.toFixed(2),
  };
}

export function jobValues(job: Job, now: number): JobFormValues {
  const values = newJobValues(workspaceKey(job.hostId, job.cwd), job.timeZone, now);
  const { schedule } = job;
  if (schedule.kind === "days") {
    values.when = schedule.days.length === ALL_DAYS.length ? "daily" : "days";
    if (values.when === "days") values.days = schedule.days;
    values.time = schedule.time;
  } else if (schedule.kind === "every") {
    const hours = schedule.minutes % 60 === 0;
    values.when = "every";
    values.every = String(hours ? schedule.minutes / 60 : schedule.minutes);
    values.everyUnit = hours ? "hours" : "minutes";
  } else {
    const wall = zonedDateTime(schedule.at, job.timeZone);
    values.when = "once";
    values.date = wall.date;
    values.time = wall.time;
  }
  return {
    ...values,
    name: job.name,
    prompt: job.prompt,
    where: job.where,
    model: job.model ? `${job.model.provider}:${job.model.modelId}` : "",
    thinking: job.thinkingLevel ?? "",
    tells: job.tells,
    catchUp: job.catchUp,
    limitMinutes: job.maxMinutes !== null,
    minutes: job.maxMinutes === null ? values.minutes : String(job.maxMinutes),
    limitCost: job.maxCost !== null,
    cost: job.maxCost === null ? values.cost : job.maxCost.toFixed(2),
  };
}

function formSchedule(values: JobFormValues, job: Job | null): JobSchedule {
  if (values.when === "every") return { kind: "every", minutes: Number(values.every) * (values.everyUnit === "hours" ? 60 : 1) };
  if (values.when !== "once") return { kind: "days", days: values.when === "daily" ? ALL_DAYS : values.days, time: values.time };
  // An untouched time keeps its instant to the second, so the server still sees the same schedule.
  if (job?.schedule.kind === "once" && job.timeZone === values.timeZone) {
    const wall = zonedDateTime(job.schedule.at, job.timeZone);
    if (wall.date === values.date && wall.time === values.time) return job.schedule;
  }
  return { kind: "once", at: zonedInstant(values.date, values.time, values.timeZone) ?? Number.NaN };
}

function candidate(values: JobFormValues, job: Job | null) {
  const [hostId, cwd] = values.workspace ? JSON.parse(values.workspace) as [string, string] : ["local", ""];
  const colon = values.model.indexOf(":");
  return {
    name: values.name,
    prompt: values.prompt,
    schedule: formSchedule(values, job),
    timeZone: values.timeZone,
    where: values.where,
    hostId,
    cwd,
    model: values.model ? { provider: values.model.slice(0, colon), modelId: values.model.slice(colon + 1) } : undefined,
    thinkingLevel: values.thinking || undefined,
    tells: values.tells,
    catchUp: values.catchUp,
    maxMinutes: values.limitMinutes ? Number(values.minutes) : null,
    maxCost: values.limitCost ? Number(values.cost) : null,
  };
}

/** The key of the sentence under the refused field. */
function fieldErrorKey(field: string, values: JobFormValues): string {
  switch (field) {
    case "name": return "scheduled.error.name";
    case "prompt": return "scheduled.error.prompt";
    case "schedule":
      if (values.when === "every") return "scheduled.error.every";
      if (values.when === "days" && values.days.length === 0) return "scheduled.error.noDays";
      if (values.when === "once" && values.date && values.time) return "scheduled.error.past";
      return "scheduled.error.time";
    case "cwd": return values.workspace ? "scheduled.error.folder" : "scheduled.error.workspace";
    case "maxMinutes": return "scheduled.error.minutes";
    case "maxCost": return "scheduled.error.cost";
    case "model": return "scheduled.error.model";
    default: return "scheduled.error.field";
  }
}

/** Where each refused field shows in the form. */
const FIELD_SLOT: Record<string, string> = {
  name: "name", prompt: "prompt", schedule: "schedule", timeZone: "schedule", where: "where", hostId: "workspace",
  cwd: "workspace", model: "model", thinkingLevel: "thinking", tells: "tells", catchUp: "catchUp",
  maxMinutes: "maxMinutes", maxCost: "maxCost",
};

export function JobForm({ initial, job, workspaces, models, clock, onDirtyChange, onCancel, onSaved }: {
  initial: JobFormValues;
  /** The job being edited; null for a new one. */
  job: Job | null;
  workspaces: WorkspaceOption[];
  models: ModelsResponse | null;
  clock: JobClock;
  onDirtyChange: (dirty: boolean) => void;
  onCancel: () => void;
  onSaved: (job: Job) => void;
}) {
  const { t, tn } = useI18n();
  const [values, setValues] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ slot: string | null; message: string } | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const dirty = JSON.stringify(values) !== JSON.stringify(initial);

  const dirtyChangeRef = useRef(onDirtyChange);
  dirtyChangeRef.current = onDirtyChange;
  useEffect(() => {
    dirtyChangeRef.current(dirty);
  }, [dirty]);
  useEffect(() => () => dirtyChangeRef.current(false), []);

  useEffect(() => {
    if (!error?.slot) return;
    const slot = formRef.current?.querySelector(`[data-slot="${error.slot}"]`);
    slot?.querySelector<HTMLElement>("input, textarea, button")?.focus();
    slot?.scrollIntoView({ block: "nearest" });
  }, [error]);

  const set = (patch: Partial<JobFormValues>) => {
    setValues((current) => ({ ...current, ...patch }));
    setError(null);
  };
  const slotError = (slot: string) => (error?.slot === slot ? error.message : undefined);
  const refuse = (field: string) => setError({ slot: FIELD_SLOT[field] ?? null, message: t(fieldErrorKey(field, values)) });

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = parseJobInput(candidate(values, job), Date.now(), job?.schedule);
    if (!parsed.ok) return refuse(parsed.field);
    setSaving(true);
    setError(null);
    try {
      const { job: saved } = job ? await updateJob(job.id, parsed.input) : await createJob(parsed.input);
      onDirtyChange(false);
      onSaved(saved);
    } catch (failure) {
      setSaving(false);
      if (failure instanceof JobApiError && failure.code === "invalid_job" && failure.field) refuse(failure.field);
      else setError({ slot: null, message: failure instanceof Error ? failure.message : String(failure) });
    }
  };

  const schedule = formSchedule(values, job);
  // nextRunAt takes only a complete schedule.
  const complete = schedule.kind === "every"
    ? Number.isInteger(schedule.minutes) && schedule.minutes >= MIN_EVERY_MINUTES && schedule.minutes <= MAX_EVERY_MINUTES
    : schedule.kind === "once" ? !Number.isNaN(schedule.at) : schedule.days.length > 0 && schedule.time !== "";
  const next = complete
    ? nextRunAt(schedule, values.timeZone, clock.now, job && JSON.stringify(job.schedule) === JSON.stringify(schedule) ? job.anchorAt : clock.now)
    : null;

  const modelList = models?.modelList ?? [];
  const modelOptions = [
    { value: "", label: t("scheduled.defaultModel") },
    ...modelList.map((model) => ({ value: `${model.provider}:${model.id}`, label: `${model.name} · ${model.provider}` })),
  ];
  if (values.model && !modelOptions.some((option) => option.value === values.model)) {
    modelOptions.push({ value: values.model, label: values.model });
  }
  const levelsFor = (model: string) => {
    const key = model || (models?.defaultModel ? `${models.defaultModel.provider}:${models.defaultModel.modelId}` : "");
    return selectableThinkingLevels(models?.thinkingLevels?.[key] ?? null);
  };
  const levels = levelsFor(values.model);
  const levelLabel = (level: string) => (level === "auto" ? t("chatInput.reasoningAuto") : level);
  const thinkingOptions = [
    { value: "", label: t("scheduled.thinkingDefault") },
    ...(values.thinking && !levels.includes(values.thinking as (typeof levels)[number]) ? [values.thinking, ...levels] : levels)
      .map((level) => ({ value: level, label: levelLabel(level) })),
  ];

  return (
    <form ref={formRef} className="scheduled-form" onSubmit={submit} noValidate aria-label={t(job ? "scheduled.editTitle" : "scheduled.newJob")}>
      <h2 className="display-serif scheduled-title-2">{t(job ? "scheduled.editTitle" : "scheduled.newJob")}</h2>

      <div data-slot="name">
        <Field label={t("scheduled.name")} error={slotError("name")}>
          <TextInput value={values.name} onChange={(name) => set({ name: name.slice(0, MAX_JOB_NAME) })} invalid={error?.slot === "name"} />
        </Field>
      </div>

      <div data-slot="prompt">
        <Field
          label={t("scheduled.prompt")}
          error={slotError("prompt")}
          hint={values.prompt.trimStart().startsWith("/") ? t("scheduled.slashHint") : undefined}
        >
          <textarea className="scheduled-input" rows={6} maxLength={MAX_JOB_PROMPT} value={values.prompt} onChange={(event) => set({ prompt: event.target.value })} />
        </Field>
      </div>

      <fieldset className="scheduled-fieldset" data-slot="schedule">
        <legend>{t("scheduled.when")}</legend>
        <div className="scheduled-segmented">
          {WHEN.map((when) => (
            <label key={when}>
              <input type="radio" name="scheduled-when" checked={values.when === when} onChange={() => set({ when })} />
              <span>{t(`scheduled.when.${when}`)}</span>
            </label>
          ))}
        </div>
        {values.when === "days" && (
          <div className="scheduled-days" role="group" aria-label={t("scheduled.when.days")}>
            {DAY_ORDER.map((day) => (
              <button
                key={day}
                type="button"
                className="scheduled-day ui-focus-ring"
                aria-pressed={values.days.includes(day)}
                aria-label={clock.fmt.weekday(day, "long")}
                onClick={() => set({ days: values.days.includes(day) ? values.days.filter((other) => other !== day) : [...values.days, day].sort((a, b) => a - b) })}
              >
                {clock.fmt.weekday(day, "short")}
              </button>
            ))}
          </div>
        )}
        <div className="scheduled-when-fields">
          {values.when === "every" ? (
            <>
              <input className="scheduled-input scheduled-number" type="number" inputMode="numeric" min={1} aria-label={t("scheduled.when.every")} value={values.every} onChange={(event) => set({ every: event.target.value })} />
              <ThemedSelect
                aria-label={t("scheduled.unit")}
                value={values.everyUnit}
                options={[{ value: "minutes", label: t("scheduled.unitMinutes") }, { value: "hours", label: t("scheduled.unitHours") }]}
                onChange={(everyUnit) => set({ everyUnit: everyUnit as JobFormValues["everyUnit"] })}
              />
            </>
          ) : (
            <>
              {values.when === "once" && (
                <input className="scheduled-input" type="date" aria-label={t("scheduled.date")} value={values.date} onChange={(event) => set({ date: event.target.value })} />
              )}
              <input className="scheduled-input" type="time" aria-label={t("scheduled.time")} value={values.time} onChange={(event) => set({ time: event.target.value })} />
            </>
          )}
        </div>
        {slotError("schedule") && <p role="alert" className="scheduled-error">{slotError("schedule")}</p>}
        <p className="scheduled-note">
          {t("scheduled.zoneNote", { zone: values.timeZone })}
          {values.timeZone !== clock.zone && (
            <button type="button" className="scheduled-link ui-focus-ring" onClick={() => set({ timeZone: clock.zone })}>{t("scheduled.deviceZone")}</button>
          )}
        </p>
        <p className="scheduled-note scheduled-next-line">{next === null ? "\u00a0" : t("scheduled.nextRun", { when: upcomingText({ t, tn }, next, clock) })}</p>
      </fieldset>

      <fieldset className="scheduled-fieldset" data-slot="where">
        <legend>{t("scheduled.where")}</legend>
        <div className="scheduled-segmented">
          {(["new", "same"] as const).map((where) => (
            <label key={where}>
              <input type="radio" name="scheduled-where" checked={values.where === where} onChange={() => set({ where })} />
              <span>{t(where === "new" ? "scheduled.whereNew" : "scheduled.whereSameLong")}</span>
            </label>
          ))}
        </div>
        {slotError("where") && <p role="alert" className="scheduled-error">{slotError("where")}</p>}
      </fieldset>

      <div data-slot="workspace">
        <Field label={t("scheduled.workspace")} error={slotError("workspace")}>
          <ThemedSelect value={values.workspace} options={workspaces} onChange={(workspace) => set({ workspace })} />
        </Field>
      </div>

      <div className="scheduled-pair">
        <div data-slot="model">
          <Field label={t("scheduled.model")} error={slotError("model")}>
            <ThemedSelect
              value={values.model}
              options={modelOptions}
              onChange={(model) => set({ model, thinking: levelsFor(model).includes(values.thinking as (typeof levels)[number]) ? values.thinking : "" })}
            />
          </Field>
        </div>
        <div data-slot="thinking">
          <Field label={t("scheduled.thinking")} error={slotError("thinking")}>
            <ThemedSelect value={values.thinking} options={thinkingOptions} onChange={(thinking) => set({ thinking })} />
          </Field>
        </div>
        <div data-slot="tells">
          <Field label={t("scheduled.tellsLabel")} error={slotError("tells")}>
            <ThemedSelect
              value={values.tells}
              options={(["always", "changed", "failed", "never"] as const).map((tells) => ({ value: tells, label: t(`scheduled.tells.${tells}`) }))}
              onChange={(tells) => set({ tells: tells as Job["tells"] })}
            />
          </Field>
        </div>
        <div data-slot="catchUp">
          <Field label={t("scheduled.catchUpLabel")} error={slotError("catchUp")}>
            <ThemedSelect
              value={values.catchUp ? "run" : "skip"}
              options={[{ value: "run", label: t("scheduled.catchUp.run") }, { value: "skip", label: t("scheduled.catchUp.skip") }]}
              onChange={(value) => set({ catchUp: value === "run" })}
            />
          </Field>
        </div>
      </div>

      <fieldset className="scheduled-fieldset">
        <legend>{t("scheduled.stopAfter")}</legend>
        <div className="scheduled-limit" data-slot="maxMinutes">
          <ToggleSwitch checked={values.limitMinutes} onChange={(limitMinutes) => set({ limitMinutes })} aria-label={t("scheduled.limitMinutes")} />
          <input className="scheduled-input scheduled-number" type="number" inputMode="numeric" min={1} aria-label={t("scheduled.minutes")} disabled={!values.limitMinutes} value={values.minutes} onChange={(event) => set({ minutes: event.target.value })} />
          <span>{t("scheduled.minutes")}</span>
        </div>
        {slotError("maxMinutes") && <p role="alert" className="scheduled-error">{slotError("maxMinutes")}</p>}
        <div className="scheduled-limit" data-slot="maxCost">
          <ToggleSwitch checked={values.limitCost} onChange={(limitCost) => set({ limitCost })} aria-label={t("scheduled.limitCost")} />
          <input className="scheduled-input scheduled-number" type="number" inputMode="decimal" min={0.01} step={0.01} aria-label={t("scheduled.cost")} disabled={!values.limitCost} value={values.cost} onChange={(event) => set({ cost: event.target.value })} />
          <span>{t("scheduled.cost")}</span>
        </div>
        {slotError("maxCost") && <p role="alert" className="scheduled-error">{slotError("maxCost")}</p>}
      </fieldset>

      <div className="scheduled-form-actions">
        <button type="submit" className="scheduled-button scheduled-button-primary ui-focus-ring" disabled={saving}>
          {t(saving ? "scheduled.saving" : job ? "scheduled.save" : "scheduled.create")}
        </button>
        <button type="button" className="scheduled-button ui-focus-ring" onClick={onCancel}>{t("scheduled.cancel")}</button>
      </div>
      {error && error.slot === null && <p role="alert" className="scheduled-error">{error.message}</p>}
    </form>
  );
}
