import { useSyncExternalStore } from "react";
import { readSessionList, subscribeSessionList, type SessionListSnapshot } from "@/lib/session-list-store";

/** The session list as the sidebar last published it; re-renders on every publish. */
export function useSessionList(): SessionListSnapshot {
  return useSyncExternalStore(subscribeSessionList, readSessionList, readSessionList);
}
