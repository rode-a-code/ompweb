"use client";

import { useCallback, useRef, useState, type RefObject } from "react";
import { GoalView, type ShownGoal } from "@/lib/web-goal";

const collapsedGoalKey = (sid: string) => `omp-web:goal-collapsed:${sid}`;

/** One chat's goal bar state: what {@link GoalView} shows, and whether this browser collapsed it. */
export function useSessionGoal(sessionIdRef: RefObject<string | null>) {
  const [view] = useState(() => new GoalView());
  const [goal, setGoal] = useState<ShownGoal | null>(null);
  const [collapsed, setCollapsedState] = useState(false);
  // Collapsed goal id per session, for the page's life when storage is blocked.
  const collapsedRef = useRef(new Map<string, string>());

  const publish = useCallback(() => {
    const next = view.shown();
    const sid = sessionIdRef.current;
    let collapsedId: string | null | undefined;
    if (next && sid) {
      collapsedId = collapsedRef.current.get(sid);
      if (collapsedId === undefined) {
        try { collapsedId = localStorage.getItem(collapsedGoalKey(sid)); } catch { collapsedId = null; }
      }
    }
    setGoal((current) => JSON.stringify(current) === JSON.stringify(next) ? current : next);
    setCollapsedState(next !== null && collapsedId === next.id);
  }, [view, sessionIdRef]);

  /** Applies a change to the view and re-renders what it shows now. */
  const update = useCallback(<T,>(change: (view: GoalView) => T): T => {
    const result = change(view);
    publish();
    return result;
  }, [view, publish]);

  const setCollapsed = useCallback((value: boolean) => {
    const sid = sessionIdRef.current;
    const id = view.shown()?.id;
    if (!sid || !id) return;
    collapsedRef.current.set(sid, value ? id : "");
    try {
      if (value) localStorage.setItem(collapsedGoalKey(sid), id);
      else localStorage.removeItem(collapsedGoalKey(sid));
    } catch { /* Storage blocked: remembered until the page closes. */ }
    publish();
  }, [view, sessionIdRef, publish]);

  return { view, goal, collapsed, update, setCollapsed };
}
