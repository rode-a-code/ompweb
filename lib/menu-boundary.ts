/** What clips a menu or panel that opens out of `el`: the nearest ancestor that hides overflow, else the viewport (painted px). */
export function getMenuBoundary(el: HTMLElement | null): { top: number; bottom: number } {
  if (typeof window === "undefined" || !el) return { top: 0, bottom: 0 };
  let node: HTMLElement | null = el.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    if (getComputedStyle(node).overflowY !== "visible") {
      const rect = node.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    }
    node = node.parentElement;
  }
  return { top: 0, bottom: window.innerHeight };
}
