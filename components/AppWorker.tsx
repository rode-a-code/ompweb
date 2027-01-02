import { useEffect, useRef, useState } from "react";
import { readDismissedVersion, rememberDismissedVersion } from "@/components/AppShell-app-update";
import { toast } from "@/components/ui/toast";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useAppUpdate, usePwaInstall } from "@/hooks/usePwa";
import { type AppUpdate, checkPageVersion, ensureAppWorker } from "@/lib/app-worker";
import { translate } from "@/lib/i18n";

const UPDATE_TOAST_ID = "app-worker-update";
const INSTALL_TOAST_ID = "app-worker-install";
/** Set once the install toast was closed (a button, the close button or a swipe): the offer is made once ever. */
const INSTALL_DISMISSED_KEY = "pwa.installDismissed";

const buttonStyle = { padding: "3px 7px", borderRadius: "var(--radius-control)", fontSize: 11, cursor: "pointer" };
const declineStyle = { ...buttonStyle, border: "1px solid var(--border)", background: "var(--bg-panel)", color: "var(--text)" };
const acceptStyle = { ...buttonStyle, border: "1px solid var(--accent-strong)", background: "var(--accent-strong)", color: "var(--on-accent)", fontWeight: 600 };
// In a compact toast the button sits in the title, which is set in the display serif.
const compactAcceptStyle = { ...acceptStyle, fontFamily: "var(--font-geist), ui-sans-serif, system-ui, sans-serif" };

interface Offer {
  id: string;
  title: string;
  /** Explains the offer; left out of the compact toast. */
  text?: string;
  action: string;
  onAction: () => void;
  onClose?: () => void;
}

/** A toast's explanatory text (if any) above the two answers an offer takes: the action and "Not now". */
function OfferBody({ text, action, onAction, onDecline }: { text?: string; action: string; onAction: () => void; onDecline: () => void }) {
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

/** The one-row form: the title with the action beside it. The toast's own close button is "Not now". */
function CompactOfferTitle({ title, action, onAction }: { title: string; action: string; onAction: () => void }) {
  return (
    <span style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
      <span>{title}</span>
      <button type="button" style={compactAcceptStyle} onClick={onAction}>{action}</button>
    </span>
  );
}

/** Both offers stay until answered. On a phone the toast overlays the transcript, so it is one row there. */
function showOffer(compact: boolean, { id, title, text, action, onAction, onClose }: Offer): void {
  const options = { id, timeout: 0, ...(onClose ? { onClose } : {}) };
  if (compact) toast.info(<CompactOfferTitle title={title} action={action} onAction={onAction} />, undefined, options);
  else toast.info(title, <OfferBody text={text} action={action} onAction={onAction} onDecline={() => toast.close(id)} />, options);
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
  // Read when an offer is made, not a dependency: turning the phone must not bring a closed offer back.
  const isMobile = useIsMobile();
  const compact = useRef(isMobile);
  compact.current = isMobile;
  const offered = useRef<AppUpdate | null>(null);

  useEffect(() => {
    void ensureAppWorker();
    void checkPageVersion();
  }, []);

  useEffect(() => {
    const before = offered.current;
    offered.current = waiting;
    // The worker of a version already offered as an outdated page: the same offer, open or dismissed.
    if (waiting && before === "page") return;
    if (!waiting) {
      // Applied by another tab: the offer is gone. A dismissed one stays closed until a newer worker is waiting.
      toast.close(UPDATE_TOAST_ID);
      return;
    }
    showOffer(compact.current, {
      id: UPDATE_TOAST_ID,
      title: translate("pwa.updateAvailable"),
      action: translate("pwa.reload"),
      onAction: () => {
        toast.close(UPDATE_TOAST_ID);
        void reload();
      },
    });
  }, [waiting, reload]);

  useEffect(() => {
    if (!canInstall || installed || installOfferClosed) return;
    showOffer(compact.current, {
      id: INSTALL_TOAST_ID,
      title: translate("pwa.install"),
      text: translate("pwa.installHint"),
      action: translate("pwa.installAction"),
      onAction: () => {
        void promptInstall().then(() => toast.close(INSTALL_TOAST_ID));
      },
      onClose: () => {
        rememberDismissedVersion(INSTALL_DISMISSED_KEY, "1");
        setInstallOfferClosed(true);
      },
    });
  }, [canInstall, installed, installOfferClosed, promptInstall]);

  return null;
}
