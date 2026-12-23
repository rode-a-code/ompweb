/** Client-side preference: whether fullscreen uses the strip beside a phone's front camera or keeps clear of it. */

import { useSyncExternalStore } from "react";

export type CameraAreaMode = "avoid" | "use";

const CAMERA_AREA_KEY = "omp-web:fullscreen-camera-area";
const CHANGE_EVENT = "omp:camera-area-change";

export function getCameraAreaMode(): CameraAreaMode {
  try {
    return window.localStorage.getItem(CAMERA_AREA_KEY) === "use" ? "use" : "avoid";
  } catch {
    return "avoid";
  }
}

/** Marks the page for the stylesheet, which drops the top inset only while the app is in fullscreen. */
export function applyCameraAreaMode(mode: CameraAreaMode = getCameraAreaMode()): void {
  document.documentElement.dataset.cameraArea = mode;
}

export function setCameraAreaMode(mode: CameraAreaMode): void {
  try {
    window.localStorage.setItem(CAMERA_AREA_KEY, mode);
  } catch {
    // storage unavailable — the choice lasts until the page reloads
  }
  applyCameraAreaMode(mode);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(onChange: () => void) {
  // The setting was changed in another tab of this browser.
  const onStorage = () => {
    applyCameraAreaMode();
    onChange();
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function useCameraAreaMode(): CameraAreaMode {
  return useSyncExternalStore(subscribe, getCameraAreaMode, () => "avoid");
}
