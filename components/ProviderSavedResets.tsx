import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { ProviderSavedResets as SavedResets, ProviderUsageReport } from "@/lib/provider-usage-types";
import { formatProviderUsageReport, formatUsageReset, usageResetDate } from "./AppShell-provider-usage";
import { ConfirmDialog } from "./ui/field";
import { toast } from "./ui/toast";

/** Resets within this of expiring are shown as a warning. */
const EXPIRES_SOON_MS = 24 * 60 * 60_000;

const expiresSoon = (resets: SavedResets) => resets.expiresAt !== undefined && resets.expiresAt - Date.now() < EXPIRES_SOON_MS;

/** How many saved resets the reports hold, as a small mark; nothing when they hold none. */
export function SavedResetsBadge({ reports }: { reports: readonly ProviderUsageReport[] }) {
  const { t } = useI18n();
  const held = reports.flatMap((report) => report.resets ?? []);
  if (held.length === 0) return null;
  const count = held.reduce((sum, resets) => sum + resets.available, 0);
  const label = t("providerUsage.savedResets", { count });
  return (
    <span role="img" title={label} aria-label={label} style={{ display: "inline-flex", alignItems: "center", gap: 2, fontFamily: "var(--font-mono)", fontSize: 10, fontWeight: 700, color: held.some(expiresSoon) ? "var(--status-warning)" : "var(--accent)", flexShrink: 0 }}>
      <RotateCcw size={10} strokeWidth={2.4} aria-hidden="true" />
      {count}
    </span>
  );
}

type RowProps = { report: ProviderUsageReport; account: string; onClaimed: () => void };

/** An account's saved resets in its expanded usage row, a line for each kind. */
export function SavedResetsRows(props: RowProps) {
  return props.report.resets?.map((resets) => <SavedResetsRow key={resets.title ?? resets.creditId ?? ""} resets={resets} {...props} />);
}

/** One kind of saved reset, with the button that spends one. A claim cannot be undone, so it asks first, showing how full
 * the limits are. */
function SavedResetsRow({ resets, report, account, onClaimed }: RowProps & { resets: SavedResets }) {
  const { t, locale } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const expiry = resets.expiresAt === undefined ? null
    : [
      t("providerUsage.savedResetExpires", { value: formatUsageReset(Math.max(0, Math.floor((resets.expiresAt - Date.now()) / 60_000)), "minutes") }),
      usageResetDate(resets.expiresAt, locale),
    ].filter(Boolean).join(" · ");
  const claim = async () => {
    setBusy(true);
    try {
      const response = await fetch("/api/provider-usage/reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: report.provider, credentialId: resets.credentialId, creditId: resets.creditId }),
      });
      const body = await response.json().catch(() => null) as { message?: string; error?: string } | null;
      if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`);
      toast.success(t("providerUsage.claimDone"), body?.message);
    } catch (error) {
      toast.error(t("providerUsage.claimFailed"), error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
      setConfirming(false);
      onClaimed();
    }
  };
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "4px 8px 7px 23px", minWidth: 0 }}>
      <span style={{ flex: 1, minWidth: 0, fontSize: 10, lineHeight: 1.45, color: "var(--text-muted)", overflowWrap: "anywhere" }}>
        {t("providerUsage.savedResets", { count: resets.available })}
        {resets.clears.length > 0 && ` · ${resets.clears.join(", ")}`}
        {expiry && <span style={{ color: expiresSoon(resets) ? "var(--status-warning)" : "var(--text-dim)" }}> · {expiry}</span>}
        {resets.claimable === 0 && resets.reason && <span style={{ color: "var(--text-dim)" }}> · {resets.reason}</span>}
      </span>
      {resets.credentialId !== undefined && (
        <button
          type="button"
          className="ui-focus-ring provider-usage-claim"
          disabled={busy || resets.claimable === 0}
          aria-label={[t("providerUsage.claimFor", { account }), resets.title].filter(Boolean).join(": ")}
          onClick={() => setConfirming(true)}
        >
          {t("providerUsage.claim")}
        </button>
      )}
      <ConfirmDialog
        open={confirming}
        onOpenChange={(open) => { if (!open && !busy) setConfirming(false); }}
        title={t("providerUsage.claimTitle")}
        description={[
          [account, resets.title].filter(Boolean).join("\n"),
          resets.clears.length > 0 ? t("providerUsage.claimClears", { limits: resets.clears.join(", ") }) : null,
          report.noLimits ? null : t("providerUsage.claimNow", { usage: formatProviderUsageReport(report, "") }),
          t("providerUsage.claimWarning"),
        ].filter(Boolean).join("\n")}
        confirmLabel={t("providerUsage.claim")}
        busy={busy}
        onConfirm={() => void claim()}
      />
    </div>
  );
}
