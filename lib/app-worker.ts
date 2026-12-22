/**
 * The app's service worker (public/sw.js): the offline shell, push and the message outbox's Background Sync all run in
 * one registration, made at app start (components/AppWorker.tsx) and shared with lib/event-stream.ts and
 * lib/notification-client.ts.
 *
 * A new worker version installs and waits. It is applied only when the user clicks Reload in the update toast
 * (applyAppUpdate): that tab posts SKIP_WAITING and reloads once the new worker controls it. Nothing reloads on its own.
 */

/** How often a tab that becomes visible asks the browser to compare /sw.js with the installed worker. */
export const APP_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

let registering: Promise<ServiceWorkerRegistration | null> | null = null;
let current: ServiceWorkerRegistration | null = null;
const watched = new WeakSet<ServiceWorkerRegistration>();
let waiting: ServiceWorker | null = null;
const listeners = new Set<() => void>();
let lastUpdateCheck = Number.NEGATIVE_INFINITY;
let applying: Promise<void> | null = null;
let visibilityBound = false;

function publish(worker: ServiceWorker | null): void {
  if (worker === waiting) return;
  waiting = worker;
  listeners.forEach((listener) => listener());
}

/**
 * Follows the registration's waiting slot. A waiting worker is an update only while another one is active: the first
 * install also passes through "waiting" for an instant, and must not be offered as a new version.
 */
function watch(registration: ServiceWorkerRegistration): void {
  const observed = new Set<ServiceWorker>();
  const refresh = () => {
    for (const worker of [registration.installing, registration.waiting]) {
      if (!worker || observed.has(worker)) continue;
      observed.add(worker);
      worker.addEventListener("statechange", refresh);
    }
    publish(registration.active ? registration.waiting ?? null : null);
  };
  registration.addEventListener("updatefound", refresh);
  refresh();
}

function onVisible(): void {
  if (document.visibilityState === "visible") void checkForAppUpdate();
}

/**
 * Registers /sw.js (concurrent callers share one request; a refused registration is retried by the next call) and
 * watches it for a waiting update. Null where workers are unsupported (insecure origin) or registration is refused.
 */
export function ensureAppWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !window.isSecureContext) return Promise.resolve(null);
  registering ??= navigator.serviceWorker
    .register("/sw.js", { scope: "/" })
    .then((registration) => {
      current = registration;
      if (!watched.has(registration)) {
        watched.add(registration);
        watch(registration);
      }
      if (!visibilityBound) {
        visibilityBound = true;
        document.addEventListener("visibilitychange", onVisible);
      }
      return registration;
    })
    .catch(() => null)
    .finally(() => {
      registering = null;
    });
  return registering;
}

export function subscribeAppUpdate(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The installed worker waiting to replace the active one, or null while the page runs the newest version. */
export function readAppUpdate(): ServiceWorker | null {
  return waiting;
}

/**
 * Applies a waiting update: asks it to activate, then reloads this tab once the new worker controls it. Other tabs keep
 * running until their own reload. With nothing waiting (another tab already applied it) a reload is what the user asked for.
 */
export function applyAppUpdate(): Promise<void> {
  const pending = current?.waiting;
  if (!pending) {
    location.reload();
    return Promise.resolve();
  }
  // new Promise, not Promise.withResolvers: this runs in the browser, where that needs Safari 17.4.
  applying ??= new Promise<void>((resolve) => {
    const onChange = () => {
      navigator.serviceWorker.removeEventListener("controllerchange", onChange);
      applying = null;
      location.reload();
      resolve();
    };
    navigator.serviceWorker.addEventListener("controllerchange", onChange);
    pending.postMessage({ type: "SKIP_WAITING" });
  });
  return applying;
}

/** Asks the browser to fetch /sw.js again (at most once per APP_UPDATE_CHECK_INTERVAL_MS), so a tab left open for days still hears about a new version. */
export async function checkForAppUpdate(): Promise<void> {
  if (!current || Date.now() - lastUpdateCheck < APP_UPDATE_CHECK_INTERVAL_MS) return;
  lastUpdateCheck = Date.now();
  try {
    await current.update();
  } catch {
    // Offline, or refused: the next visible tab checks again.
  }
}

/** Forgets the registration and everything observed about it. */
export function resetAppWorkerForTests(): void {
  registering = null;
  current = null;
  waiting = null;
  listeners.clear();
  lastUpdateCheck = Number.NEGATIVE_INFINITY;
  applying = null;
  if (visibilityBound && typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
  visibilityBound = false;
}
