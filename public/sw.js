// omp-web service worker: shows notifications and opens their session on click, sends the message outbox a closed tab
// left (Background Sync), and keeps the app shell, its hashed /assets/ files and its event-stream worker available
// offline. API requests, streams, uploads and previews never pass through it: only the browser and the server see them.

// scripts/build-client.ts replaces the token with a 12-hex hash of the built shell, so every build installs as a new
// worker with fresh caches. Any other value is a development server, whose shell changes on every edit and is never
// cached: its fetch handler lets everything through.
const VERSION = "__OMPWEB_SHELL_VERSION__";
const RELEASE = /^[0-9a-f]{12}$/.test(VERSION);
const SHELL_CACHE = `ompweb-shell-${VERSION}`;
const ASSETS_CACHE = `ompweb-assets-${VERSION}`;
// dist/index.html renders every page of the app, and the server never serves that path itself, so the key cannot be
// mistaken for a fetched response. The per-request bits in the shell (title, manifest theme) are corrected at runtime.
const SHELL_URL = "/index.html";

// The first version that caches (a fresh profile, or an upgrade from the push-only worker, which never cached anything)
// has nothing to lose, so it takes over at once: waiting for a Reload click would leave the app uncached for no reason.
// A version that finds an earlier one's shell cache installs and waits instead: it takes over when the user reloads
// through the app (SKIP_WAITING message, lib/app-worker.ts) or once every tab has closed. lib/app-worker.ts makes the
// same cache check, so only a waiting update that did not skip is offered as one.
self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cachedBefore = await caches.keys().then((names) => names.some((name) => name.startsWith("ompweb-shell-")), () => false);
    if (!cachedBefore) await self.skipWaiting();
  })());
});

// Earlier versions' caches stay until this version has a shell of its own (storeShell): an update activated while
// offline, or by the next start of the app, still has a shell to open.
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("message", (event) => {
  if (event.data?.type === "omp-outbox-capability") event.ports[0]?.postMessage({ type: "omp-outbox-capability", version: 2 });
  else if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    // Unreadable payload: still show something (iOS revokes silent pushes).
  }
  const requestId = typeof data.requestId === "string"
    ? data.requestId
    : typeof data.dialog?.requestId === "string" ? data.dialog.requestId : "";
  const job = data.job && typeof data.job === "object" && typeof data.job.id === "string" && data.job.id
    ? { id: data.job.id, hostId: data.job.hostId || "", cwd: data.job.cwd || "" }
    : null;
  const shown = {
    type: data.type === "error" || (data.type === "job" && Boolean(data.job?.failed)) ? "error" : "info",
    title: data.title || "omp web",
    body: data.body || "",
    tag: data.tag || "",
    sessionId: data.sessionId || "",
  };
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(shown.title, {
        body: shown.body,
        icon: "/icon-192.png",
        badge: "/badge-96.png",
        tag: shown.tag || undefined,
        renotify: Boolean(shown.tag),
        data: { url: data.url || "/", sessionId: shown.sessionId, ...(requestId ? { requestId } : {}), ...(job ? { job } : {}) },
      });
      // Open tabs list it in their Notifications tab, like a notification the page showed itself.
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) client.postMessage({ type: "omp-notification-shown", notification: shown });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { url = "/", sessionId = "", job = null } = event.notification.data || {};
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const client = windows.find((candidate) => candidate.focused) || windows.find((candidate) => candidate.visibilityState === "visible") || windows[0];
      if (client) {
        try {
          await client.focus();
          // The app selects the session or job in place, keeping its live state. Any
          // other page (the sign-in screen after the cookie expired) loads the
          // session URL, which the sign-in screen carries through as `next`.
          if (new URL(client.url).pathname === "/") {
            if (sessionId) client.postMessage({ type: "omp-open-session", sessionId });
            else if (job && typeof job.id === "string" && job.id) client.postMessage({ type: "omp-open-scheduled", jobId: job.id });
          } else {
            await client.navigate(url);
          }
          return;
        } catch {
          // focus() or navigate() can be refused; open a window instead.
        }
      }
      await self.clients.openWindow(url);
    })(),
  );
});

// Background Sync (docs/specs/2026-11-04-message-outbox-design.md O2): the browser fires it once online, even with no
// tab open. The event-stream worker's IndexedDB outbox (lib/event-stream-worker.ts) is sent like the worker sends it.
self.addEventListener("sync", (event) => {
  if (event.tag === "omp-outbox") event.waitUntil(flushOutbox());
});

// Offline shell. Only GET requests to this origin are handled: /api/* (streams, uploads, file previews), /_bun/*,
// other origins and non-GET requests get no respondWith, so the browser talks to the server directly.
self.addEventListener("fetch", (event) => {
  if (!RELEASE) return;
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    if (!/^\/api(\/|$)/.test(url.pathname)) event.respondWith(shellFromNetwork(event));
  } else if (url.pathname.startsWith("/assets/") || (url.pathname === "/event-stream-worker.js" && /^\?v=[0-9a-f]{12}$/.test(url.search))) {
    event.respondWith(assetFromCache(event));
  }
});

/** Only a same-origin 200 that no redirect led to is ever stored. */
const isStorable = (response) => response.status === 200 && response.type === "basic" && !response.redirected;

/** Best effort: a full quota or a failing Cache API never breaks the response the page is waiting for. True once stored. */
async function store(cacheName, key, copy) {
  try {
    const cache = await caches.open(cacheName);
    await cache.put(key, copy);
    return true;
  } catch {
    // Not cached this time; the next successful load tries again.
    return false;
  }
}

/**
 * A cached answer from an earlier version of this worker, newest first: the fallback of a request the network could not
 * answer, so an update never leaves an offline app blank. Online, a version only ever reads its own caches.
 */
async function fromEarlierVersion(key, prefix) {
  const names = (await caches.keys()).filter((name) => name.startsWith(prefix) && name !== SHELL_CACHE && name !== ASSETS_CACHE).reverse();
  for (const cacheName of names) {
    const cached = await caches.match(key, { cacheName, ignoreVary: true });
    if (cached) return cached;
  }
  return undefined;
}

/** Earlier versions' caches go once this version holds a shell of its own; other storage is not ours to touch. */
async function dropEarlierVersions() {
  try {
    const names = (await caches.keys()).filter((name) => (name.startsWith("ompweb-shell-") || name.startsWith("ompweb-assets-")) && name !== SHELL_CACHE && name !== ASSETS_CACHE);
    await Promise.all(names.map((name) => caches.delete(name)));
  } catch {
    // Cleaned up by the next page load.
  }
}

async function storeShell(copy) {
  if (await store(SHELL_CACHE, SHELL_URL, copy)) await dropEarlierVersions();
}

/**
 * A page load asked for anew. Android restores a closed app with a request that prefers the browser's HTTP cache, which
 * would bring back the page (and with it the app version) saved for that address days ago without asking the server.
 * Built from the address: a browser refuses to copy a navigation request with changes. A redirect stays the browser's.
 */
const freshPage = (request) => fetch(request.url, {
  cache: "no-cache", credentials: "include", redirect: "manual", headers: { accept: request.headers.get("accept") ?? "text/html" },
});

/**
 * Network first, so a slow link still gets the server's answer; the cached shell answers only when the server cannot be
 * reached. The page streams from the network while the shell is stored from a clone, kept alive by waitUntil.
 */
async function shellFromNetwork(event) {
  let response;
  try {
    response = await freshPage(event.request);
  } catch (error) {
    const cached = await caches.match(SHELL_URL, { cacheName: SHELL_CACHE, ignoreVary: true }) ?? await fromEarlierVersion(SHELL_URL, "ompweb-shell-");
    if (!cached) throw error;
    return cached;
  }
  // A signed-out visit answers with a redirect, which is passed through and never stored.
  if (isStorable(response) && (response.headers.get("content-type") ?? "").startsWith("text/html")) {
    event.waitUntil(storeShell(response.clone()));
  }
  return response;
}

/**
 * /assets/ files carry their content hash in the name (served immutable) and the event-stream worker in its query, so
 * the first copy is the only fetch. An app opened offline needs that worker: it is what connects once the server is back.
 */
async function assetFromCache(event) {
  const cached = await caches.match(event.request, { cacheName: ASSETS_CACHE, ignoreVary: true });
  if (cached) return cached;
  let response;
  try {
    response = await fetch(event.request);
  } catch (error) {
    const earlier = await fromEarlierVersion(event.request, "ompweb-assets-");
    if (!earlier) throw error;
    return earlier;
  }
  if (isStorable(response)) event.waitUntil(store(ASSETS_CACHE, event.request, response.clone()));
  return response;
}

const done = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

function markOutboxFailed(db, id, error) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("entries", "readwrite");
    transaction.oncomplete = () => resolve();
    transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error("Could not save the outbox failure"));
    const store = transaction.objectStore("entries");
    const request = store.get(id);
    request.onsuccess = () => {
      const entry = request.result;
      // Another sender may have accepted and deleted it while this request was in flight.
      if (entry?.state === "sending") store.put({ ...entry, state: "failed", error });
    };
  });
}

/** Remove the accepted local add and its same-session, exact-intent retry lineage atomically. */
function deleteOutboxEntry(db, id, replaces, sessionId, intent) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("entries", "readwrite");
    transaction.oncomplete = () => resolve();
    transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error("Could not remove the outbox entry"));
    const store = transaction.objectStore("entries");
    const request = store.getAll();
    request.onsuccess = () => {
      const entries = request.result;
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      let lineageRoot = replaces;
      if (lineageRoot === undefined && intent.replaces !== undefined) {
        const root = replacementRoot(intent, byId);
        const original = root === null ? undefined : byId.get(root);
        if (original?.sessionId === sessionId && original.state === "failed" && sameOutboxIntent(original, intent)) lineageRoot = root;
      }
      for (const entry of entries) {
        if (entry.sessionId !== sessionId) continue;
        if (entry.id === id) {
          store.delete(entry.id);
          continue;
        }
        if (lineageRoot === undefined || !sameOutboxIntent(entry, intent)
          || entry.id !== lineageRoot && replacementRoot(entry, byId) !== lineageRoot) continue;
        store.delete(entry.id);
      }
    };
  });
}

// The immutable intent used by the server's retry digest: mode, text, images and upload IDs.
function sameOutboxIntent(a, b) {
  if (a.mode !== b.mode || a.message !== b.message) return false;
  const aImages = a.images;
  const bImages = b.images;
  const imageCount = aImages?.length ?? 0;
  if (imageCount !== (bImages?.length ?? 0)) return false;
  for (let index = 0; index < imageCount; index++) {
    const left = aImages?.[index];
    const right = bImages?.[index];
    if (left?.type !== right?.type || left?.data !== right?.data || left?.mimeType !== right?.mimeType) return false;
  }
  const aUploads = a.uploads;
  const bUploads = b.uploads;
  const uploadCount = aUploads?.length ?? 0;
  if (uploadCount !== (bUploads?.length ?? 0)) return false;
  for (let index = 0; index < uploadCount; index++) if (aUploads?.[index] !== bUploads?.[index]) return false;
  return true;
}

// Only same-session failed parents with the exact intent prove a local retry lineage.
function replacementRoot(entry, entries) {
  if (entry.replaces === undefined) return entry.id;
  const seen = new Set([entry.id]);
  let id = entry.replaces;
  if (!id) return null;
  while (true) {
    if (seen.has(id)) return null;
    seen.add(id);
    const parent = entries.get(id);
    if (!parent || parent.sessionId !== entry.sessionId || parent.state !== "failed") return id;
    if (!sameOutboxIntent(parent, entry)) return null;
    if (parent.replaces === undefined) return id;
    id = parent.replaces;
    if (!id) return null;
  }
}
// Legacy rows predate every sequenced add; timestamp ties already lost their original ordering.
function compareOutbox(a, b) {
  return (a.enqueueOrder ?? 0) - (b.enqueueOrder ?? 0) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function readOutboxForSync(db) {
  return new Promise((resolve, reject) => {
    let entries;
    try {
      const transaction = db.transaction("entries", "readwrite");
      const store = transaction.objectStore("entries");
      const request = store.getAll();
      transaction.oncomplete = () => resolve(entries);
      transaction.onabort = transaction.onerror = request.onerror = () => reject(transaction.error || request.error || new Error("Could not read the outbox"));
      request.onsuccess = () => {
        entries = request.result;
        const byId = new Map(entries.map((entry) => [entry.id, entry]));
        for (let index = 0; index < entries.length; index++) {
          const entry = entries[index];
          if (entry.state !== "sending" || entry.replaces === undefined) continue;
          const root = replacementRoot(entry, byId);
          if (root === null) {
            const failed = { ...entry, state: "failed", error: "This retry chain is invalid; retry the original message." };
            entries[index] = failed;
            byId.set(entry.id, failed);
            store.put(failed);
          } else if (root !== entry.replaces) {
            const normalized = { ...entry, replaces: root };
            entries[index] = normalized;
            byId.set(entry.id, normalized);
            store.put(normalized);
          }
        }
      };
    } catch (error) {
      reject(error);
    }
  });
}

function acceptedOutboxEntry(reply, id) {
  const entry = reply?.data?.entry;
  return reply?.success === true && entry?.id === id &&
    typeof entry.sessionId === "string" && entry.sessionId.length > 0 &&
    ["prompt", "followUp", "steer"].includes(entry.mode) &&
    ["held", "waiting_host", "delivering", "failed", "delivered"].includes(entry.state) &&
    (entry.images === undefined || Array.isArray(entry.images) && entry.images.every((image) => image?.type === "image" && typeof image.data === "string" && typeof image.mimeType === "string")) &&
    (entry.uploads === undefined || Array.isArray(entry.uploads) && entry.uploads.every((upload) => typeof upload === "string")) &&
    (entry.error === undefined || typeof entry.error === "string") &&
    (entry.mayHaveBeenSent === undefined || typeof entry.mayHaveBeenSent === "boolean") &&
    (entry.replaces === undefined || typeof entry.replaces === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(entry.replaces)) &&
    typeof entry.message === "string" && typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt) && entry.createdAt >= 0
    ? entry : null;
}


async function flushOutbox() {
  const open = indexedDB.open("omp-web-outbox", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("entries", { keyPath: "id" });
  const db = await done(open);
  try {
    const entries = await readOutboxForSync(db);
    // Oldest first, and a session's later entries wait while an earlier one fails: the server queues by arrival.
    entries.sort(compareOutbox);
    const waiting = new Set();
    for (const initial of entries) {
      const { id, sessionId } = initial;
      if (initial.state !== "sending" || waiting.has(sessionId)) continue;
      // A running worker may have added or accepted an entry since our snapshot: only the shared session head can go.
      const current = await readOutboxForSync(db);
      const head = current.filter((entry) => entry.sessionId === sessionId && entry.state === "sending").sort(compareOutbox)[0];
      if (!head || head.id !== id) continue;
      const { scope, advisor, mode, message, images, uploads, uploadProofs, replaces, createdAt } = head;
      // Expired or unscoped rows are never rebound: they are not sent, so they stop blocking that session's later entries.
      const stale = Date.now() - createdAt > 7 * 24 * 60 * 60 * 1000 ? "Not sent within 7 days."
        : typeof scope !== "string" || !scope ? "This message has no saved installation or sign-in scope and cannot be sent." : null;
      if (stale) {
        await markOutboxFailed(db, id, stale);
        continue;
      }
      let status = 0;
      let error;
      let accepted = null;
      let timer;
      try {
        // Include the body read: a half-open POST must not keep every later sync entry waiting forever.
        const body = JSON.stringify({ type: "outbox_add", id, scope, mode, message, images, uploads, uploadProofs, replaces });
        const controller = new AbortController();
        timer = setTimeout(() => controller.abort(), 40_000 + Math.ceil(body.length / 2));
        const response = await fetch(`/api/agent/${encodeURIComponent(sessionId)}${advisor === true ? "?advisor=1" : ""}`, { method: "POST", headers: { "Content-Type": "application/json" }, body, signal: controller.signal });
        const reply = await response.json().catch((error) => {
          if (controller.signal.aborted) throw error;
        });
        if (typeof reply?.error === "string") error = reply.error;
        accepted = acceptedOutboxEntry(reply, id);
        status = response.status >= 200 && response.status < 300 && !accepted ? 0 : response.status;
      } catch {
        // Offline or timed out: retried below.
      } finally {
        clearTimeout(timer);
      }
      if (status >= 200 && status < 300) {
        const confirmedReplaces = accepted?.replaces === replaces ? accepted.replaces : undefined;
        await deleteOutboxEntry(db, id, confirmedReplaces, sessionId, head);
      } else if (status === 0 || status === 401 || status === 408 || status === 423 || status === 429 || status >= 500) waiting.add(sessionId);
      else await markOutboxFailed(db, id, error || `HTTP ${status}`);
    }
    if (waiting.size > 0) throw new Error("omp-outbox: entries left to send");
  } finally {
    db.close();
  }
}
