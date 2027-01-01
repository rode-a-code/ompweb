"use client";

import { Check } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { NOTIFICATION_LEVELS, type NotificationLevel } from "@/lib/notification-levels";

/** The notification level choice of a session or workspace row, as menu
 *  items: Default (what the workspace or app sets), All, Only questions and
 *  errors, Off. `workspaceLevel`, when given, names what Default inherits. */
export function NotificationLevelMenuItems({ current, workspaceLevel, onChoose }: {
  current: NotificationLevel | null;
  workspaceLevel?: NotificationLevel | null;
  onChoose: (level: NotificationLevel | null) => void;
}) {
  const { t } = useI18n();
  const choices: Array<{ level: NotificationLevel | null; label: string }> = [
    {
      level: null,
      label: workspaceLevel
        ? t("notificationLevel.defaultWorkspace", { level: t(`notificationLevel.${workspaceLevel}`) })
        : t("notificationLevel.default"),
    },
    ...NOTIFICATION_LEVELS.map((level) => ({ level, label: t(`notificationLevel.${level}`) })),
  ];
  return (
    <div role="group" aria-label={t("notificationLevel.title")} className="sidebar-menu-group">
      <div aria-hidden="true" className="sidebar-menu-heading">{t("notificationLevel.title")}</div>
      {choices.map(({ level, label }) => {
        const checked = current === level;
        return (
          <button
            key={level ?? "default"}
            type="button"
            role="menuitemradio"
            aria-checked={checked}
            className="sidebar-menu-item sidebar-category-item"
            onClick={() => onChoose(level)}
          >
            <span className="sidebar-category-label">{label}</span>
            <Check size={12} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0, visibility: checked ? "visible" : "hidden" }} />
          </button>
        );
      })}
    </div>
  );
}
