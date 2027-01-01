"use client";

import { Lock, LockOpen } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { lockNow, useLock } from "@/lib/lock-store";
import { openPinDialog } from "./PinDialog";
import { SidebarIconButton } from "./SessionSidebar-chrome";
import { Tooltip } from "./ui/primitives";

/**
 * The sidebar header's padlock: one tap locks, a tap while locked asks for the PIN. While locked, a dot on its corner
 * counts the protected sessions at work, in the "needs input" colour when one of them waits for an answer.
 */
export function LockButton() {
  const { t, tn } = useI18n();
  const { configured, locked, working, waiting } = useLock();
  const busy = locked && working > 0;

  let label = t(!configured ? "lock.setUp" : locked ? "lock.unlockAction" : "lock.lockAction");
  if (busy) {
    const sessions = tn("lock.working", working);
    label = waiting > 0
      ? t("lock.statusWaiting", { working: sessions, waiting: tn("lock.waiting", waiting) })
      : t("lock.status", { working: sessions });
  }
  const Icon = locked ? Lock : LockOpen;

  return (
    <Tooltip content={label} side="bottom">
      <SidebarIconButton
        label={label}
        onClick={() => {
          if (!configured) openPinDialog("set");
          else if (locked) openPinDialog("unlock");
          else lockNow();
        }}
      >
        <span style={{ position: "relative", display: "inline-flex" }}>
          <Icon size={14} strokeWidth={1.9} aria-hidden="true" />
          {busy && (
            <span className="lock-badge" data-waiting={waiting > 0 || undefined} aria-hidden="true">
              {working > 9 ? "9+" : working}
            </span>
          )}
        </span>
      </SidebarIconButton>
    </Tooltip>
  );
}
