import { useSyncExternalStore } from "react";
import { Maximize, Minimize } from "lucide-react";
import { useI18n } from "@/lib/i18n";

function subscribe(onChange: () => void) {
  document.addEventListener("fullscreenchange", onChange);
  return () => document.removeEventListener("fullscreenchange", onChange);
}

/** Puts the whole app in the browser's fullscreen, which hides the address bar and, on phones, the system bars.
 * Renders nothing where the browser has no element fullscreen (iPhone Safari). */
export function FullscreenButton({ onToggle }: { onToggle?: () => void }) {
  const { t } = useI18n();
  const active = useSyncExternalStore(subscribe, () => Boolean(document.fullscreenElement));
  if (!document.fullscreenEnabled) return null;
  const label = t(active ? "appShell.exitFullscreen" : "appShell.enterFullscreen");
  return (
    <button
      type="button"
      onClick={() => {
        onToggle?.();
        // Refused when the browser does not count the click as the user's own; the button then just stays as it is.
        (active ? document.exitFullscreen() : document.documentElement.requestFullscreen({ navigationUI: "hide" })).catch(() => {});
      }}
      title={label}
      aria-label={label}
      className="shell-toolbar-btn ui-focus-ring"
    >
      {active ? <Minimize size={16} strokeWidth={1.8} aria-hidden="true" /> : <Maximize size={16} strokeWidth={1.8} aria-hidden="true" />}
    </button>
  );
}
