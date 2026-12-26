/**
 * Client-side preference: how much of its process (its steps and the agent's comments along the way) a turn shows, in
 * every chat. `auto` shows a running turn's process and closes a finished turn to its final reply; `minimized` and
 * `shown` apply to every turn, the running one included.
 */

export type ProcessDetails = "auto" | "minimized" | "shown";

const PROCESS_DETAILS_KEY = "omp-web:process-details";
/** The switch this preference replaced; its `true` meant `shown`. It is read until a value was stored under the new key. */
const LEGACY_KEEP_COMMENTS_KEY = "omp-web:keep-agent-comments";

export function getProcessDetails(): ProcessDetails {
  try {
    const stored = window.localStorage.getItem(PROCESS_DETAILS_KEY);
    if (stored === "minimized" || stored === "shown") return stored;
    if (stored === null && window.localStorage.getItem(LEGACY_KEEP_COMMENTS_KEY) === "true") return "shown";
  } catch {
    // storage unavailable — the default
  }
  return "auto";
}

export function setProcessDetails(value: ProcessDetails): void {
  try {
    window.localStorage.setItem(PROCESS_DETAILS_KEY, value);
    window.localStorage.removeItem(LEGACY_KEEP_COMMENTS_KEY);
  } catch {
    // The preference still applies for this page load.
  }
}

/**
 * Whether a turn's process starts open. The running one is open unless minimized. A finished one is open when every
 * turn is shown, or under `auto` when its run ended while the reader was away from the end: closing it then would move
 * what they are reading.
 */
export function turnStartsOpen(preference: ProcessDetails, live: boolean, keptOpen: boolean): boolean {
  if (live) return preference !== "minimized";
  return preference === "shown" || (preference === "auto" && keptOpen);
}

/** What the top bar's button changes the preference to: minimized, unless it already is. */
export function toggledProcessDetails(preference: ProcessDetails): ProcessDetails {
  return preference === "minimized" ? "shown" : "minimized";
}
