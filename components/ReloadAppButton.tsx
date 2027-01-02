import { useState } from "react";
import { RotateCw } from "lucide-react";
import { reloadAppFromServer } from "@/lib/app-worker";
import { translate, useI18n } from "@/lib/i18n";
import { toast } from "./ui/toast";

const TOAST_ID = "app-reload";

/** Loads the app from the server again and says so: a running toast until the page goes (or, when the user keeps the
 * page because of a draft, for a while), or why nothing happened. */
export async function reloadApp(): Promise<void> {
  toast.info(translate("pwa.reloadingApp"), undefined, { id: TOAST_ID, timeout: 30_000 });
  if (await reloadAppFromServer()) return;
  toast.close(TOAST_ID);
  toast.error(translate("pwa.reloadFailed"), translate("pwa.reloadFailedHint"));
}

/** The installed app has no browser reload button: this one also drops what the browser kept of the app. */
export function ReloadAppButton({ onStart, labelled = false }: { onStart?: () => void; labelled?: boolean }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const label = t("pwa.reloadApp");
  const reload = () => {
    onStart?.();
    setBusy(true);
    void reloadApp().finally(() => setBusy(false));
  };
  if (labelled) {
    return (
      <button type="button" onClick={reload} disabled={busy} style={{ padding: "6px 10px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "transparent", color: "var(--text)", cursor: busy ? "not-allowed" : "pointer", fontSize: 12, display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
        <RotateCw size={13} aria-hidden="true" /> {label}
      </button>
    );
  }
  return (
    <button type="button" onClick={reload} disabled={busy} title={label} aria-label={label} className="shell-toolbar-btn ui-focus-ring">
      <RotateCw size={16} strokeWidth={1.8} aria-hidden="true" />
    </button>
  );
}
