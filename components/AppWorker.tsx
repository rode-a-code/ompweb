import { useEffect, useState } from "react";
import { readDismissedVersion, rememberDismissedVersion } from "@/components/AppShell-app-update";
import { toast } from "@/components/ui/toast";
import { ensureAppWorker } from "@/lib/app-worker";
import { translate } from "@/lib/i18n";
import { useAppUpdate, usePwaInstall } from "@/hooks/usePwa";

const UPDATE_TOAST_ID = "app-worker-update";
const INSTALL_TOAST_ID = "app-worker-install";
/** Set once the install toast was closed (a button, the close button or a swipe): the offer is made once ever. */
const INSTALL_DISMISSED_KEY = "pwa.installDismissed";

const buttonStyle = { padding: "3px 7px", borderRadius: "var(--radius-control)", fontSize: 11, cursor: "pointer" };
const declineStyle = { ...buttonStyle, border: "1px solid var(--border)", background: "var(--bg-panel)", color: "var(--text)" };
const acceptStyle = { ...buttonStyle, border: "1px solid var(--accent-strong)", background: "var(--accent-strong)", color: "var(--on-accent)", fontWeight: 600 };

/** A toast's explanatory text (if any) above the two answers the worker's offers take: the action and "Not now". */
function WorkerToastBody({ text, action, onAction, onDecline }: {
  text?: string;
  action: string;
  onAction: () => void;
  onDecline: () => void;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
      {text && <div>{text}</div>}
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <button type="button" style={acceptStyle} onClick={onAction}>{action}</button>
        <button type="button" style={declineStyle} onClick={onDecline}>{translate("pwa.notNow")}</button>
      </div>
    </div>
  );
}

/**
 * Registers the service worker at app start and speaks for it: a waiting update, and the browser's one-time install
 * offer, each as a toast the user answers (never an automatic reload). Renders nothing; the toasts need the app's
 * ToastProvider (AppShell), so a page without it, like the sign-in screen, shows none.
 */
export function AppWorker() {
  const { waiting, reload } = useAppUpdate();
  const { canInstall, installed, promptInstall } = usePwaInstall();
  const [installOfferClosed, setInstallOfferClosed] = useState(() => readDismissedVersion(INSTALL_DISMISSED_KEY) !== null);

  useEffect(() => {
    void ensureAppWorker();
  }, []);

  useEffect(() => {
    if (!waiting) {
      // Applied by another tab: the offer is gone. A dismissed one stays closed until a newer worker is waiting.
      toast.close(UPDATE_TOAST_ID);
      return;
    }
    toast.info(
      translate("pwa.updateAvailable"),
      <WorkerToastBody
        action={translate("pwa.reload")}
        onAction={() => {
          toast.close(UPDATE_TOAST_ID);
          void reload();
        }}
        onDecline={() => toast.close(UPDATE_TOAST_ID)}
      />,
      { id: UPDATE_TOAST_ID, timeout: 0 },
    );
  }, [waiting, reload]);

  useEffect(() => {
    if (!canInstall || installed || installOfferClosed) return;
    const closeOffer = () => toast.close(INSTALL_TOAST_ID);
    toast.info(
      translate("pwa.install"),
      <WorkerToastBody
        text={translate("pwa.installHint")}
        action={translate("pwa.installAction")}
        onAction={() => {
          void promptInstall().then(closeOffer);
        }}
        onDecline={closeOffer}
      />,
      {
        id: INSTALL_TOAST_ID,
        timeout: 0,
        onClose: () => {
          rememberDismissedVersion(INSTALL_DISMISSED_KEY, "1");
          setInstallOfferClosed(true);
        },
      },
    );
  }, [canInstall, installed, installOfferClosed, promptInstall]);

  return null;
}
