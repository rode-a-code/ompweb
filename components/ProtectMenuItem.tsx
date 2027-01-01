"use client";

import { useSyncExternalStore, type CSSProperties, type MouseEvent } from "react";
import { Lock } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { lockRequest, readLock, subscribeLock, useLock } from "@/lib/lock-store";
import type { LockRequest } from "@/lib/session-lock-types";
import { withUnlocked } from "./PinDialog";
import { toast } from "./ui/toast";

/** The "Protect" entry of the sidebar's session and workspace menus, and the padlock beside a protected row's name. */

type SessionProtection = "none" | "own" | "workspace";

/** Read per row, so that only a row whose protection changed renders again. */
function useSessionProtection(sessionId: string): SessionProtection {
  const read = (): SessionProtection => {
    const { ids, sessions } = readLock();
    return !ids.has(sessionId) ? "none" : sessions.has(sessionId) ? "own" : "workspace";
  };
  return useSyncExternalStore(subscribeLock, read, read);
}

const itemStyle: CSSProperties = { display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", fontSize: 11 };

/** A PIN is set or entered first when this browser needs one. */
function useProtect(): (request: Extract<LockRequest, { op: "protect" }>) => void {
  const { t } = useI18n();
  return (request) => withUnlocked(() => {
    void lockRequest(request).then((result) => {
      if (!result.ok) toast.error(t("lock.protectFailed"));
    });
  });
}

function ProtectItem({ label, disabled, color, onClick }: { label: string; disabled?: boolean; color?: string; onClick: (event: MouseEvent) => void }) {
  return (
    <button type="button" role="menuitem" className="sidebar-menu-item" disabled={disabled} onClick={onClick} style={disabled ? { ...itemStyle, color: "var(--text-dim)", cursor: "default" } : color ? { ...itemStyle, color } : itemStyle}>
      {label}
    </button>
  );
}

export function ProtectSessionMenuItem({ sessionId, onChosen }: { sessionId: string; onChosen: () => void }) {
  const { t } = useI18n();
  const protection = useSessionProtection(sessionId);
  const protect = useProtect();
  if (protection === "workspace") return <ProtectItem label={t("lock.protectedByWorkspace")} disabled onClick={onChosen} />;
  return (
    <ProtectItem
      label={t(protection === "own" ? "lock.unprotect" : "lock.protect")}
      onClick={(event) => {
        event.stopPropagation();
        onChosen();
        protect({ op: "protect", sessionId, on: protection !== "own" });
      }}
    />
  );
}

/** `keys`: the workspace's `workspaceMarkKeys`. */
export function ProtectWorkspaceMenuItem({ keys, onChosen }: { keys: string[]; onChosen: () => void }) {
  const { t } = useI18n();
  const { workspaces } = useLock();
  const protect = useProtect();
  const marked = keys.some((key) => workspaces.has(key));
  if (keys.length === 0) return null;
  return (
    <ProtectItem
      color="var(--text)"
      label={t(marked ? "lock.unprotect" : "lock.protect")}
      onClick={() => {
        onChosen();
        protect({ op: "protect", workspaces: keys, on: !marked });
      }}
    />
  );
}

function ProtectedIcon({ size, marginLeft }: { size: number; marginLeft?: number }) {
  const { t } = useI18n();
  return (
    <span role="img" title={t("lock.protected")} aria-label={t("lock.protected")} style={{ display: "inline-flex", flexShrink: 0, marginLeft, color: "var(--text-dim)" }}>
      <Lock size={size} strokeWidth={2.2} aria-hidden="true" />
    </span>
  );
}

export function ProtectedSessionIcon({ sessionId }: { sessionId: string }) {
  return useSessionProtection(sessionId) === "none" ? null : <ProtectedIcon size={10} marginLeft={5} />;
}

export function ProtectedWorkspaceIcon({ keys }: { keys: string[] }) {
  const { workspaces } = useLock();
  return keys.some((key) => workspaces.has(key)) ? <ProtectedIcon size={11} /> : null;
}
