import { useSyncExternalStore } from "react";

/**
 * Client-side composer preferences (localStorage). These live outside the
 * native OMP config because they are ompweb UI behaviors.
 */

export type SubmitDuringRunBehavior = "steer" | "queue";

const SUBMIT_DURING_RUN_KEY = "omp-web:submit-during-run";

/** The default, applied when nothing was ever stored under the key. */
export const DEFAULT_SUBMIT_DURING_RUN_BEHAVIOR: SubmitDuringRunBehavior = "steer";

/**
 * How a composer submit during a run is delivered. Defaults to `steer`, which
 * reaches the agent while it works. While a `!!` shell command owns the session
 * the server queues a steer as a follow-up, so nothing is lost there.
 *
 * Only an explicitly stored choice overrides the default.
 */
export function getSubmitDuringRunBehavior(): SubmitDuringRunBehavior {
  if (typeof window === "undefined") return DEFAULT_SUBMIT_DURING_RUN_BEHAVIOR;
  try {
    const value = window.localStorage.getItem(SUBMIT_DURING_RUN_KEY);
    if (value === "steer" || value === "queue") return value;
  } catch {
    // storage unavailable — fall through to the default
  }
  return DEFAULT_SUBMIT_DURING_RUN_BEHAVIOR;
}

export function setSubmitDuringRunBehavior(behavior: SubmitDuringRunBehavior): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SUBMIT_DURING_RUN_KEY, behavior);
  } catch {
    // storage unavailable — the preference simply won't persist
  }
}

/** Ghost-text word completion: `auto` enables it only with a physical keyboard. */
export type WordCompletionMode = "auto" | "on" | "off";

const WORD_COMPLETION_KEY = "omp-web:word-completion";

export function getWordCompletionMode(): WordCompletionMode {
  if (typeof window === "undefined") return "auto";
  try {
    const value = window.localStorage.getItem(WORD_COMPLETION_KEY);
    if (value === "auto" || value === "on" || value === "off") return value;
  } catch {
    // storage unavailable — fall through to the default
  }
  return "auto";
}

export function setWordCompletionMode(mode: WordCompletionMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(WORD_COMPLETION_KEY, mode);
  } catch {
    // storage unavailable — the preference simply won't persist
  }
}

/**
 * Whether ghost text is on. Browsers cannot see an on-screen keyboard, so
 * `auto` goes by the primary pointer: a mouse/trackpad (`pointer: fine`)
 * means a physical keyboard is likely; touch devices bring their own
 * keyboard suggestions and have no Tab key.
 */
export function isWordCompletionEnabled(mode: WordCompletionMode = getWordCompletionMode()): boolean {
  if (mode !== "auto") return mode === "on";
  return typeof window !== "undefined" && window.matchMedia("(pointer: fine)").matches;
}

/** Whether the composer shows the tool preset badge and the + menu's Tools entry. Off by default: new sessions still use the stored preset. */
const SHOW_TOOLS_CONTROL_KEY = "omp-web:show-tools-control";
const SHOW_TOOLS_CONTROL_EVENT = "omp:show-tools-control-change";

export function getShowToolsControl(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(SHOW_TOOLS_CONTROL_KEY) === "true";
  } catch {
    // storage unavailable — fall through to the default
  }
  return false;
}

export function setShowToolsControl(show: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SHOW_TOOLS_CONTROL_KEY, String(show));
  } catch {
    // storage unavailable — the preference simply won't persist
  }
  window.dispatchEvent(new Event(SHOW_TOOLS_CONTROL_EVENT));
}

function subscribeShowToolsControl(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(SHOW_TOOLS_CONTROL_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(SHOW_TOOLS_CONTROL_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

export function useShowToolsControl(): boolean {
  return useSyncExternalStore(subscribeShowToolsControl, getShowToolsControl, () => false);
}
