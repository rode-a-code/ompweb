/** How long the first render waits for the fonts: a first visit on a slow link starts in the fallback fonts instead. */
export const FONT_WAIT_MS = 300;

/**
 * The theme's web fonts, loaded before anything is set in them. A browser asks for a font only once text on screen needs it, and a
 * session's saved copy paints at once: its messages would show in a fallback font, wrap again a frame later and push the chat around.
 * Resolves when they are ready (a few milliseconds from the browser's cache), when one fails, or after `FONT_WAIT_MS`.
 */
export async function themeFontsReady(): Promise<void> {
  if (!document.fonts) return;
  const style = getComputedStyle(document.documentElement);
  const families = ["--font-sans", "--font-mono", "--font-serif"].map((name) => style.getPropertyValue(name).trim()).filter(Boolean);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, FONT_WAIT_MS); });
  await Promise.race([Promise.allSettled(families.map((family) => document.fonts.load(`16px ${family}`))), late]);
  clearTimeout(timer);
}
