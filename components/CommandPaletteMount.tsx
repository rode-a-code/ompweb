"use client";

import dynamic from "@/lib/dynamic";
import { useEffect, useRef, useState } from "react";
import type { SessionInfo } from "@/lib/types";
import { useSessionList } from "@/hooks/useSessionList";
import { CYCLE_SESSION_TAB_EVENT } from "@/hooks/useKeyboardShortcuts";
import type { SessionTab } from "./SessionTabs";

const CommandPalette = dynamic(() => import("./CommandPalette").then((module) => module.CommandPalette));

function tabKey(id: string, hostId: string | undefined): string {
  return `${hostId ?? "local"}:${id}`;
}

type Props = {
  onSelectSession: (session: SessionInfo) => void;
  onNewSession: () => void;
  currentModel?: string | null;
  /** Tabs open in this window, in tab-strip order; localStorage is shared by every window. */
  openSessionTabs?: readonly SessionTab[];
};

/**
 * Keeps the command palette chunk out of the initial shell. The first
 * Ctrl/Cmd+K or explicit toolbar action mounts it with the palette already
 * open; subsequent shortcuts are handled by the palette itself.
 */
export function CommandPaletteMount(props: Props) {
  const [loaded, setLoaded] = useState(false);
  const [openRequest, setOpenRequest] = useState(0);
  const { sessions } = useSessionList();
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const tabsRef = useRef(props.openSessionTabs ?? []);
  tabsRef.current = props.openSessionTabs ?? [];
  const selectSessionRef = useRef(props.onSelectSession);
  selectSessionRef.current = props.onSelectSession;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (!loaded) {
          setLoaded(true);
          setOpenRequest((request) => request + 1);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [loaded]);

  useEffect(() => {
    const onOpenRequest = () => {
      setLoaded(true);
      setOpenRequest((request) => request + 1);
    };
    window.addEventListener("omp:open-command-palette", onOpenRequest);
    return () => window.removeEventListener("omp:open-command-palette", onOpenRequest);
  }, []);

  useEffect(() => {
    const onCycleTab = (event: Event) => {
      const direction = (event as CustomEvent<{ direction?: unknown }>).detail?.direction;
      if (direction !== 1 && direction !== -1) return;
      const byKey = new Map(sessionsRef.current.map((session) => [tabKey(session.id, session.hostId), session]));
      const tabs = tabsRef.current.filter((tab) => byKey.has(tabKey(tab.id, tab.hostId)));
      if (tabs.length < 2) return;
      const params = new URLSearchParams(window.location.search);
      const currentKey = tabKey(params.get("session") ?? "", params.get("host") ?? undefined);
      const currentIndex = tabs.findIndex((tab) => tabKey(tab.id, tab.hostId) === currentKey);
      const nextIndex = currentIndex < 0
        ? (direction === 1 ? 0 : tabs.length - 1)
        : (currentIndex + direction + tabs.length) % tabs.length;
      const next = byKey.get(tabKey(tabs[nextIndex].id, tabs[nextIndex].hostId));
      if (next) selectSessionRef.current(next);
    };
    window.addEventListener(CYCLE_SESSION_TAB_EVENT, onCycleTab);
    return () => window.removeEventListener(CYCLE_SESSION_TAB_EVENT, onCycleTab);
  }, []);

  if (!loaded) return null;
  return <CommandPalette {...props} initialOpen={openRequest > 0} openRequest={openRequest} />;
}
