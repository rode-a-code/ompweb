import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { HeldMessage } from "./useAgentSession-queue";

/** How long a message for omp's queue may take before it shows as a held bubble with its status instead. */
const ARRIVING_MS = 1000;

/** A steer or follow-up on its way into omp's queue; one known not to get there (failed, host offline) is not. */
function isArriving(held: HeldMessage): boolean {
  return held.mode !== "prompt" && held.state !== "failed" && held.state !== "waiting_host";
}

/** Splits the held messages: `arriving` ones show as rows of the composer's queue strip, where omp is about to list
 * them, the others as bubbles in the chat. A message that became a bubble stays one. */
export function useArrivingQueued(held: HeldMessage[]): { arriving: HeldMessage[]; bubbles: HeldMessage[] } {
  const [late, setLate] = useState<ReadonlySet<string>>(new Set());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const idsRef = useRef<ReadonlySet<string>>(new Set());
  // Before the paint: one that waited before this view opened is a bubble from the first frame.
  useLayoutEffect(() => {
    const pending = timers.current;
    const ids = idsRef.current = new Set(held.map((entry) => entry.id));
    for (const [id, timer] of pending) {
      if (ids.has(id)) continue;
      clearTimeout(timer);
      pending.delete(id);
    }
    const markLate = (id: string) => setLate((current) => current.has(id) ? current : new Set([...current, id].filter((each) => idsRef.current.has(each))));
    for (const entry of held) {
      if (entry.mode === "prompt" || late.has(entry.id)) continue;
      if (!isArriving(entry)) markLate(entry.id);
      else if (!pending.has(entry.id)) {
        if (Date.now() - entry.createdAt > ARRIVING_MS) markLate(entry.id);
        else pending.set(entry.id, setTimeout(() => markLate(entry.id), ARRIVING_MS));
      }
    }
  }, [held, late]);
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
    };
  }, []);
  return useMemo(() => {
    const arriving = held.filter((entry) => isArriving(entry) && !late.has(entry.id));
    return { arriving, bubbles: arriving.length ? held.filter((entry) => !arriving.includes(entry)) : held };
  }, [held, late]);
}
