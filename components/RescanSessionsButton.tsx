import { useState } from "react";
import { DatabaseZap } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { toast } from "./ui/toast";

/** Has the server forget what it cached of the session files and read them all again: the manual way out of a stale
 * session list, apart from the sidebar's refresh, which keeps the caches. */
export function RescanSessionsButton({ onStart, onDone }: { onStart?: () => void; onDone: () => void }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const label = t("appShell.rescanSessions");
  const rescan = async () => {
    onStart?.();
    setBusy(true);
    try {
      const response = await fetch("/api/sessions/rescan", { method: "POST" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      onDone();
      toast.success(t("appShell.rescanDone"));
    } catch (error) {
      toast.error(t("appShell.rescanFailed"), error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" onClick={() => void rescan()} disabled={busy} title={label} aria-label={label} className="shell-toolbar-btn ui-focus-ring">
      <DatabaseZap size={16} strokeWidth={1.8} aria-hidden="true" />
    </button>
  );
}
