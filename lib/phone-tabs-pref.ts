/** Client-side preference: whether phones show the strip of open-session tabs. Tablets and computers always do. */

import { useSyncExternalStore } from "react";

/** `auto` hides the strip while the on-screen keyboard is up; `off` never shows it. */
export type PhoneTabsMode = "auto" | "off";

const PHONE_TABS_KEY = "omp-web:phone-tabs";
const CHANGE_EVENT = "omp:phone-tabs-change";

export function getPhoneTabsMode(): PhoneTabsMode {
  try {
    return window.localStorage.getItem(PHONE_TABS_KEY) === "off" ? "off" : "auto";
  } catch {
    return "auto";
  }
}

export function setPhoneTabsMode(mode: PhoneTabsMode): void {
  try {
    window.localStorage.setItem(PHONE_TABS_KEY, mode);
  } catch {
    // storage unavailable — the preference simply won't persist
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(onChange: () => void) {
  window.addEventListener(CHANGE_EVENT, onChange);
  // The setting was changed in another tab of this browser.
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

export function usePhoneTabsMode(): PhoneTabsMode {
  return useSyncExternalStore(subscribe, getPhoneTabsMode, () => "auto");
}

/** A phone by its screen, so that one turned sideways (wider than the mobile breakpoint) still counts.
 * Android calls a screen whose short side is 600 px or more a tablet. */
export function isPhoneScreen(narrowViewport: boolean): boolean {
  return narrowViewport || (window.matchMedia("(pointer: coarse)").matches && Math.min(window.screen.width, window.screen.height) < 600);
}
