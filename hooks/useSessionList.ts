import { useCallback, useSyncExternalStore } from "react";
import { readSessionList, subscribeSessionList, type SessionListSnapshot } from "@/lib/session-list-store";
import { LOCAL_HOST_ID } from "@/lib/project-ordering";
import type { SessionInfo } from "@/lib/types";

/** The session list as the sidebar last published it; re-renders on every publish. */
export function useSessionList(): SessionListSnapshot {
  return useSyncExternalStore(subscribeSessionList, readSessionList, readSessionList);
}

/**
 * One session's row by id and host, including its `wakeups`, so a list refresh reaches an open chat even when its
 * `session` prop never changes. Running-only publishes keep the same row object and do not re-render the caller.
 */
export function useSessionListRow(sessionId: string | null | undefined, hostId?: string | null): SessionInfo | null {
  const getSnapshot = useCallback(() => {
    if (!sessionId) return null;
    const wantedHost = hostId || LOCAL_HOST_ID;
    return readSessionList().sessions.find((row) => row.id === sessionId && (row.hostId ?? LOCAL_HOST_ID) === wantedHost) ?? null;
  }, [sessionId, hostId]);
  return useSyncExternalStore(subscribeSessionList, getSnapshot, getSnapshot);
}

const readWakeupsPaused = () => readSessionList().wakeupsPaused === true;
const readServerWakeupsPaused = () => false;

/** Whether Agent tools is off, so pending wake-ups are paused. */
export function useWakeupsPaused(): boolean {
  return useSyncExternalStore(subscribeSessionList, readWakeupsPaused, readServerWakeupsPaused);
}
