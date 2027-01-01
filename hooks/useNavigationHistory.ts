"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  canGoNavigationBack,
  canGoNavigationForward,
  createNavigationHistory,
  navigationStepIndex,
  peekNavigationEntry,
  pushNavigationEntry,
  removeNavigationEntryAt,
  stepNavigationHistory,
  type NavigationEntry,
  type NavigationHistory,
  type SkipNavigationEntry,
} from "@/lib/navigation-history";

export interface NavigationHistoryController {
  /** A previous view exists (enables the Navigate-back button). */
  canBack: boolean;
  /** A forward view exists (enables the Navigate-forward button). */
  canForward: boolean;
  /**
   * Record the currently displayed view. Re-recording the entry the cursor
   * already sits on is a no-op, so AppShell's view-change effect can call
   * this unconditionally: back/forward application re-records its own target
   * and pushes nothing, while every other view change pushes normally.
   */
  record: (entry: NavigationEntry) => void;
  /** The entry one step back/forward without moving the cursor. */
  peekBack: () => NavigationEntry | null;
  peekForward: () => NavigationEntry | null;
  /** Move the cursor one step — call only after the peeked entry resolved. */
  commitBack: () => void;
  commitForward: () => void;
  /** Drop the peeked entry (its session is gone) so the next peek skips it. */
  dropPeekedBack: () => void;
  dropPeekedForward: () => void;
}

/**
 * In-app back/forward over visited chat views (see lib/navigation-history.ts
 * for why this is not the browser History API). AppShell drives it:
 *
 *   record()      from a view-change effect (every session switch, new chat,
 *                 fork, created session, close);
 *   peek/commit   around resolving the target session — peek, fetch the
 *                 session by id, commit + select it, and dropPeeked when the
 *                 id no longer resolves so navigation skips dead entries.
 */
export function useNavigationHistory(skip?: SkipNavigationEntry): NavigationHistoryController {
  const [history, setHistory] = useState<NavigationHistory>(createNavigationHistory);

  // Synced in an effect (render-phase ref writes violate compiler rules) so
  // peek()/dropPeeked() stay dependency-stable for AppShell callbacks.
  const historyRef = useRef(history);
  useEffect(() => {
    historyRef.current = history;
  }, [history]);

  const record = useCallback((entry: NavigationEntry) => {
    setHistory((prev) => pushNavigationEntry(prev, entry));
  }, []);

  const peekBack = useCallback(() => peekNavigationEntry(historyRef.current, -1, skip), [skip]);
  const peekForward = useCallback(() => peekNavigationEntry(historyRef.current, 1, skip), [skip]);
  const commitBack = useCallback(() => {
    setHistory((prev) => stepNavigationHistory(prev, -1, skip));
  }, [skip]);
  const commitForward = useCallback(() => {
    setHistory((prev) => stepNavigationHistory(prev, 1, skip));
  }, [skip]);
  const dropPeekedBack = useCallback(() => {
    setHistory((prev) => removeNavigationEntryAt(prev, navigationStepIndex(prev, -1, skip)));
  }, [skip]);
  const dropPeekedForward = useCallback(() => {
    setHistory((prev) => removeNavigationEntryAt(prev, navigationStepIndex(prev, 1, skip)));
  }, [skip]);

  return useMemo(() => ({
    canBack: canGoNavigationBack(history, skip),
    canForward: canGoNavigationForward(history, skip),
    record,
    peekBack,
    peekForward,
    commitBack,
    commitForward,
    dropPeekedBack,
    dropPeekedForward,
  }), [history, skip, record, peekBack, peekForward, commitBack, commitForward, dropPeekedBack, dropPeekedForward]);
}
