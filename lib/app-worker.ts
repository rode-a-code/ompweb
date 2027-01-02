/**
 * The app's service worker (public/sw.js): the offline shell, push and the message outbox's Background Sync all run in
 * one registration, made at app start (components/AppWorker.tsx) and shared with lib/event-stream.ts and
 * lib/notification-client.ts.
 *
 * A new worker version installs and waits, unless no earlier version cached anything yet (then it takes over at once,
 * see public/sw.js). A waiting one is applied only when the user clicks Reload in the update toast (applyAppUpdate): that
 * tab posts SKIP_WAITING and reloads once the new worker controls it. Nothing reloads on its own.
 *
 * The page itself can be older than the server without a worker waiting (a phone that kept it open, or a browser that
 * restored a saved copy), so its own version is compared with the server's too: an older or newer page is the same offer.
 */

/** How often a tab that becomes visible asks the browser to compare /sw.js with the installed worker. */
export const APP_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
/** How often a tab that becomes visible asks the server for its version. */
export const PAGE_VERSION_CHECK_INTERVAL_MS = 10 * 60 * 1000;
/** How long a reload waits for the server to answer, and then for the newest worker to take over. */
const RELOAD_STEP_TIMEOUT_MS = 15_000;
/** The version this page's code was built as. */
export const PAGE_VERSION = process.env.OMP_WEB_PUBLIC_APP_VERSION ?? "0.0.0";

/** What there is to load: a worker waiting to take over, or only a page whose code is another version than the server. */
export type AppUpdate = ServiceWorker | "page";

let registering: Promise<ServiceWorkerRegistration | null> | null = null;
let current: ServiceWorkerRegistration | null = null;
const watched = new WeakSet<ServiceWorkerRegistration>();
let waiting: ServiceWorker | null = null;
let pageOutdated = false;
const listeners = new Set<() => void>();
let lastUpdateCheck = Number.NEGATIVE_INFINITY;
let lastVersionCheck = Number.NEGATIVE_INFINITY;
let applying: Promise<void> | null = null;
let visibilityBound = false;

function publish(worker: ServiceWorker | null): void {
  if (worker === waiting) return;
  waiting = worker;
  listeners.forEach((listener) => listener());
}

/**
 * Follows the registration's waiting slot. A waiting worker is an update only while another one is active (the first
 * install also passes through "waiting" for an instant) and only when it does not take over by itself.
 */
function watch(registration: ServiceWorkerRegistration): void {
  const observed = new Set<ServiceWorker>();
  const offerIfUpdate = async (candidate: ServiceWorker) => {
    // The check public/sw.js makes at install: a worker that finds no shell cache from an earlier version (the first
    // caching version, or an upgrade from the push-only worker) skips waiting by itself. That is an install finishing,
    // not an update to offer. Without a Cache API there is nothing to be updated either.
    let cachedBefore = false;
    try {
      cachedBefore = (await caches.keys()).some((name) => name.startsWith("ompweb-shell-"));
    } catch {
      // No Cache API: nothing was cached, nothing to update.
    }
    if (!cachedBefore) return;
    // The slot may have moved on while the cache was read: a worker that skipped waiting is already active.
    if (registration.active && registration.waiting === candidate) publish(candidate);
  };
  const refresh = () => {
    for (const worker of [registration.installing, registration.waiting]) {
      if (!worker || observed.has(worker)) continue;
      observed.add(worker);
      worker.addEventListener("statechange", refresh);
    }
    const candidate = registration.active ? registration.waiting ?? null : null;
    if (!candidate) publish(null);
    else if (candidate !== waiting) void offerIfUpdate(candidate);
  };
  registration.addEventListener("updatefound", refresh);
  refresh();
}

function onVisible(): void {
  if (document.visibilityState !== "visible") return;
  void checkForAppUpdate();
  void checkPageVersion();
}

/**
 * Registers /sw.js (concurrent callers share one request; a refused registration is retried by the next call) and
 * watches it for a waiting update. Null where workers are unsupported (insecure origin) or registration is refused.
 */
export function ensureAppWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || typeof document === "undefined") return Promise.resolve(null);
  // Also without worker support: the page's own version is still compared.
  if (!visibilityBound) {
    visibilityBound = true;
    document.addEventListener("visibilitychange", onVisible);
  }
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return Promise.resolve(null);
  registering ??= navigator.serviceWorker
    .register("/sw.js", { scope: "/" })
    .then((registration) => {
      current = registration;
      if (!watched.has(registration)) {
        watched.add(registration);
        watch(registration);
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

/** What a reload would bring, or null while the page runs the newest version. */
export function readAppUpdate(): AppUpdate | null {
  return waiting ?? (pageOutdated ? "page" : null);
}

/**
 * Applies a waiting update: asks it to activate, then reloads this tab once the new worker controls it. Other tabs keep
 * running until their own reload. With nothing waiting (another tab already applied it, or only the page is outdated) the
 * newest worker is fetched first, so the same offer does not come back right after the reload.
 */
export function applyAppUpdate(): Promise<void> {
  const pending = current?.waiting;
  if (!pending) return takeNewestWorker().then(() => location.reload());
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

/** Compares this page's version with the server's (at most once per PAGE_VERSION_CHECK_INTERVAL_MS). */
export async function checkPageVersion(): Promise<void> {
  if (Date.now() - lastVersionCheck < PAGE_VERSION_CHECK_INTERVAL_MS) return;
  lastVersionCheck = Date.now();
  try {
    const response = await fetch("/api/app-info", { cache: "no-store" });
    // Signed out, or a server from before this route: nothing to compare.
    if (response.status >= 500) throw new Error(`HTTP ${response.status}`);
    if (!response.ok) return;
    const { version } = await response.json() as { version?: unknown };
    const outdated = typeof version === "string" && version !== PAGE_VERSION;
    if (outdated === pageOutdated) return;
    pageOutdated = outdated;
    listeners.forEach((listener) => listener());
  } catch {
    // Offline, or the server is restarting: the next visible tab asks again at once.
    lastVersionCheck = Number.NEGATIVE_INFINITY;
  }
}

/** Resolves once `done` holds, looking again at each state change of `worker`. */
function workerState(worker: ServiceWorker, done: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (!done()) return;
      worker.removeEventListener("statechange", check);
      resolve();
    };
    worker.addEventListener("statechange", check);
    check();
  });
}

/** Fetches the newest service worker and lets it take over, within RELOAD_STEP_TIMEOUT_MS; then, or when that fails, the page can reload. */
async function takeNewestWorker(): Promise<void> {
  const take = async () => {
    const registration = current ?? await ensureAppWorker();
    if (!registration) return;
    await registration.update();
    const installing = registration.installing;
    if (installing) await workerState(installing, () => installing.state !== "installing");
    const next = registration.waiting;
    if (!next) return;
    next.postMessage({ type: "SKIP_WAITING" });
    await workerState(next, () => next.state === "activated" || next.state === "redundant");
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, RELOAD_STEP_TIMEOUT_MS); });
  // A failure leaves the worker as it is: the page is loaded again all the same.
  await Promise.race([take().catch(() => {}), limit]);
  clearTimeout(timer);
}

/**
 * Loads the app from the server again, page, code and service worker, whatever copy of it the browser had kept. Drafts,
 * settings, saved chats, unsent messages, the sign-in and notifications stay, and so does the copy for starting offline
 * (the page that loads replaces it): the user can still refuse the reload, or the connection can drop before it.
 * False, with nothing done, when the server does not answer.
 */
export async function reloadAppFromServer(): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RELOAD_STEP_TIMEOUT_MS);
  try {
    // Also replaces the copy of this address in the browser's own cache.
    const page = await fetch(location.href, { cache: "reload", signal: controller.signal });
    if (!page.ok) return false;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
  await takeNewestWorker();
  location.reload();
  return true;
}

/** Forgets the registration and everything observed about it. */
export function resetAppWorkerForTests(): void {
  registering = null;
  current = null;
  waiting = null;
  pageOutdated = false;
  listeners.clear();
  lastUpdateCheck = Number.NEGATIVE_INFINITY;
  lastVersionCheck = Number.NEGATIVE_INFINITY;
  applying = null;
  if (visibilityBound && typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
  visibilityBound = false;
}
