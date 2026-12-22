"use client";

import { useSyncExternalStore } from "react";
import { applyAppUpdate, readAppUpdate, subscribeAppUpdate } from "@/lib/app-worker";

/** What the browser's install prompt can be asked after beforeinstallprompt fired (Chromium only; other browsers never fire it). */
interface InstallPrompt {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export type InstallOutcome = "accepted" | "dismissed" | "unavailable";

// useSyncExternalStore reads through these on every render and needs the same function each time.
const readNone = () => null;
const readFalse = () => false;

let deferredPrompt: (Event & InstallPrompt) | null = null;
let installed = false;
const installListeners = new Set<() => void>();
let installSubscribers = 0;

const readCanInstall = () => deferredPrompt !== null;
/** An installed app launched on its own is not a browser tab; the standalone display mode is how the page can tell. */
const readInstalled = () => installed || (typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches);
const notifyInstall = () => installListeners.forEach((listener) => listener());

// The app's own toast offers the install instead of the browser's infobar.
const onInstallPrompt = (event: Event) => {
  event.preventDefault();
  deferredPrompt = event as Event & InstallPrompt;
  notifyInstall();
};
const onInstalled = () => {
  installed = true;
  deferredPrompt = null;
  notifyInstall();
};

function subscribeInstall(listener: () => void): () => void {
  if (installSubscribers++ === 0) {
    window.addEventListener("beforeinstallprompt", onInstallPrompt);
    window.addEventListener("appinstalled", onInstalled);
  }
  installListeners.add(listener);
  return () => {
    installListeners.delete(listener);
    if (--installSubscribers === 0) {
      window.removeEventListener("beforeinstallprompt", onInstallPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    }
  };
}

/** Shows the browser's install prompt (call it from a click). An offer can be shown once; whatever the user answers,
 * the next beforeinstallprompt is a new offer. "unavailable" when no offer is held or the browser refuses to show it. */
export async function promptInstall(): Promise<InstallOutcome> {
  const prompt = deferredPrompt;
  deferredPrompt = null;
  notifyInstall();
  if (!prompt) return "unavailable";
  try {
    await prompt.prompt();
    return (await prompt.userChoice).outcome;
  } catch {
    return "unavailable";
  }
}

/** The worker waiting to replace the active one (null while the page runs the newest version); `reload` applies it. */
export function useAppUpdate(): { waiting: ServiceWorker | null; reload: () => Promise<void> } {
  return { waiting: useSyncExternalStore(subscribeAppUpdate, readAppUpdate, readNone), reload: applyAppUpdate };
}

/** `canInstall` while the browser holds an install offer nobody took yet; `installed` inside the installed app. */
export function usePwaInstall(): { canInstall: boolean; installed: boolean; promptInstall: () => Promise<InstallOutcome> } {
  return {
    canInstall: useSyncExternalStore(subscribeInstall, readCanInstall, readFalse),
    installed: useSyncExternalStore(subscribeInstall, readInstalled, readFalse),
    promptInstall,
  };
}

/** Forgets a held install offer and an install that happened (page-lifetime state the tests would otherwise share). */
export function resetPwaInstallForTests(): void {
  deferredPrompt = null;
  installed = false;
}
