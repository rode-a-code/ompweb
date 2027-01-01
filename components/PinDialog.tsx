"use client";

import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/primitives";
import { Field } from "@/components/ui/field";
import { useI18n } from "@/lib/i18n";
import { lockRequest, pinWaitRemaining, readLock, type LockResult } from "@/lib/lock-store";

/** `set` a first PIN, `unlock` with it, or `change` it. */
export type PinDialogMode = "set" | "unlock" | "change";

interface PinRequest {
  /** Each request gets a dialog of its own: one opened as another closes must not inherit its fields. */
  id: number;
  mode: PinDialogMode;
  /** Runs after the PIN was accepted. */
  then?: () => void;
}

let request: PinRequest | null = null;
let requests = 0;
const listeners = new Set<() => void>();

function publish(next: PinRequest | null): void {
  request = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const readRequest = () => request;

export function openPinDialog(mode: PinDialogMode, then?: () => void): void {
  publish({ id: ++requests, mode, then });
}

/** Runs `action` once this browser may see protected sessions: a first PIN is set, or the PIN entered, before. */
export function withUnlocked(action: () => void): void {
  const { configured, locked } = readLock();
  if (!configured) openPinDialog("set", action);
  else if (locked) openPinDialog("unlock", action);
  else action();
}

/** Renders whichever PIN dialog was asked for. Mounted once, by the shell. */
export function PinDialogHost() {
  const open = useSyncExternalStore(subscribe, readRequest, readRequest);
  if (!open) return null;
  return (
    <PinDialog
      key={open.id}
      mode={open.mode}
      onClose={() => publish(null)}
      onDone={() => {
        publish(null);
        open.then?.();
      }}
    />
  );
}

const DIGITS_ONLY = /\D/g;

// Not a password field: browsers offer to save one at every unlock, `autoComplete="off"` or not. CSS masks the digits.
function PinField({ label, value, onChange, autoFocus }: { label: string; value: string; onChange: (value: string) => void; autoFocus?: boolean }) {
  return (
    <Field label={label}>
      <input
        type="text"
        inputMode="numeric"
        autoComplete="off"
        className="pin-input"
        maxLength={12}
        autoFocus={autoFocus}
        value={value}
        onChange={(event) => onChange(event.target.value.replace(DIGITS_ONLY, ""))}
      />
    </Field>
  );
}

function formatWait(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function PinDialog({ mode, onClose, onDone }: { mode: PinDialogMode; onClose: () => void; onDone: () => void }) {
  const { t } = useI18n();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState(pinWaitRemaining);

  const waiting = wait > 0;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setWait(pinWaitRemaining()), 500);
    return () => clearInterval(timer);
  }, [waiting]);

  const title = t(mode === "set" ? "lock.setTitle" : mode === "unlock" ? "lock.unlockTitle" : "lock.changeTitle");
  const complete = (mode === "set" || current.length >= 4) && (mode === "unlock" || (next.length >= 4 && repeat.length >= 4));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!complete || busy || waiting) return;
    if (mode !== "unlock" && next !== repeat) {
      setRepeat("");
      setError(t("lock.mismatch"));
      return;
    }
    setBusy(true);
    setError("");
    const result: LockResult = await lockRequest(
      mode === "set" ? { op: "setup", pin: next }
        : mode === "unlock" ? { op: "unlock", pin: current }
          : { op: "change-pin", pin: current, next },
    );
    if (result.ok) {
      onDone();
      return;
    }
    setBusy(false);
    setCurrent("");
    setWait(pinWaitRemaining());
    // The countdown line speaks for a refused wait.
    setError(result.code === "wrong_pin" ? t("lock.wrongPin") : result.code === "pin_wait" ? "" : result.message);
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent ariaLabel={title} className="pin-dialog" style={{ width: 360, maxWidth: "min(92vw, 360px)" }}>
        <DialogTitle>{title}</DialogTitle>
        <form onSubmit={(event) => void submit(event)} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {mode === "set" && (
            <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.5, color: "var(--text-muted)" }}>{t("lock.setDescription")}</p>
          )}
          {mode !== "set" && (
            <PinField label={t(mode === "unlock" ? "lock.pin" : "lock.currentPin")} value={current} onChange={setCurrent} autoFocus />
          )}
          {mode !== "unlock" && (
            <>
              <PinField label={t(mode === "set" ? "lock.pinDigits" : "lock.newPin")} value={next} onChange={setNext} autoFocus={mode === "set"} />
              <PinField label={t("lock.pinRepeat")} value={repeat} onChange={setRepeat} />
            </>
          )}
          <p role="status" className="pin-dialog-message">
            {waiting ? t("lock.wait", { time: formatWait(wait) }) : error}
          </p>
          <div className="dialog-actions" style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button type="button" className="dialog-action pin-dialog-cancel" onClick={onClose}>{t("lock.cancel")}</button>
            <button type="submit" className="dialog-action pin-dialog-submit" disabled={!complete || busy || waiting}>
              {t(mode === "set" ? "lock.setPin" : mode === "unlock" ? "lock.unlockSubmit" : "lock.changePin")}
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
