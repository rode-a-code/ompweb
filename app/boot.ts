// Imported first by client.tsx so it runs before AppShell's module evaluates and registers its own popstate listeners.
import { SIDEBAR_HISTORY_BRIDGE_SCRIPT } from "@/lib/sidebar-history-bridge";
import { themeFontsReady } from "@/lib/theme-fonts";

/** Started here, so that the fonts load while the rest of the bundle evaluates. */
export const fontsReady = themeFontsReady();

const script = document.createElement("script");
script.textContent = SIDEBAR_HISTORY_BRIDGE_SCRIPT;
document.head.append(script);
