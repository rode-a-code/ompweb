/** How far the session being opened has got, for the loading screen: waiting for the server, then downloading. */

import { useSyncExternalStore } from "react";

export interface SessionLoadProgress {
  /** `performance.now()` when the request went out. */
  startedAt: number;
  /** null while the server has not answered; then the transcript is on its way. */
  download: {
    receivedBytes: number;
    /** Size before compression, when the server names it. */
    totalBytes: number | null;
    /** What the server says it spent on this request. */
    serverMs: number | null;
  } | null;
}

let progress: SessionLoadProgress | null = null;
/** Only the newest load reports: an older request may still be arriving. */
let latest = 0;
const listeners = new Set<() => void>();

function publish(token: number, next: SessionLoadProgress | null): void {
  if (token !== latest) return;
  progress = next;
  for (const listener of listeners) listener();
}

function serverMillis(header: string | null): number | null {
  const spans = [...(header ?? "").matchAll(/;\s*dur=([\d.]+)/g)];
  return spans.length > 0 ? spans.reduce((sum, [, ms]) => sum + Number(ms), 0) : null;
}

export function trackSessionLoad() {
  const token = ++latest;
  const startedAt = performance.now();
  publish(token, { startedAt, download: null });
  return {
    /** The same answer, its body counted as it is read. */
    response(res: Response): Response {
      if (!res.ok || !res.body) return res;
      const total = Number(res.headers.get("x-body-bytes")) || null;
      const serverMs = serverMillis(res.headers.get("server-timing"));
      let receivedBytes = 0;
      const report = () => publish(token, { startedAt, download: { receivedBytes, totalBytes: total, serverMs } });
      report();
      const counted = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          receivedBytes += chunk.byteLength;
          report();
          controller.enqueue(chunk);
        },
      }));
      return new Response(counted, res);
    },
    done(): void {
      publish(token, null);
    },
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSessionLoadProgress(): SessionLoadProgress | null {
  return useSyncExternalStore(subscribe, () => progress, () => null);
}
