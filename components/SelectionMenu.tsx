"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, MessageSquarePlus } from "lucide-react";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { useI18n } from "@/lib/i18n";

/** The composer text after "Add to chat": the draft trimmed at its end, a blank line, one `> ` per selected line
 *  (`>` alone for an empty line, so the quote stays one block), then the empty line the caret lands on. */
export function buildQuotedDraft(draft: string, selection: string): string {
  const lines = selection.split("\n");
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const head = draft.trimEnd();
  return `${head ? `${head}\n\n` : ""}${lines.map((line) => (line.trim() ? `> ${line}` : ">")).join("\n")}\n\n`;
}

const VIEWPORT_MARGIN = 8;
/** Room for the handle a touch browser draws below the end of a selection. */
const HANDLE_CLEARANCE = 28;

interface SelectedText {
  text: string;
  /** Viewport coordinates: the selection's horizontal centre and the edge below its last line. */
  centerX: number;
  bottom: number;
}

export function SelectionMenu({ transcriptRef, onAddToChat }: {
  /** The transcript (`[role="log"]`): a selection anywhere else, the composer included, gets no menu. */
  transcriptRef: RefObject<HTMLElement | null>;
  /** The selected text; the owner puts it into the composer. */
  onAddToChat: (selection: string) => void;
}) {
  const { t } = useI18n();
  const { copied, copy } = useCopyFeedback();
  const [selected, setSelected] = useState<SelectedText | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // True from pressing a menu button until that pointer is released. The press itself may collapse the native
  // selection (a tap outside it dismisses it on Android) before the button acts, so the menu must survive it.
  const pressingRef = useRef(false);

  const readSelection = useCallback((): SelectedText | null => {
    const selection = document.getSelection();
    const transcript = transcriptRef.current;
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1 || !transcript) return null;
    const range = selection.getRangeAt(0);
    if (!transcript.contains(range.commonAncestorContainer)) return null;
    const text = selection.toString();
    if (!text.trim()) return null;
    const rect = range.getBoundingClientRect();
    // Scrolled out of sight: no menu for text that cannot be seen.
    if (rect.bottom < 0 || rect.top > window.innerHeight) return null;
    return { text, centerX: (rect.left + rect.right) / 2, bottom: rect.bottom };
  }, [transcriptRef]);

  useEffect(() => {
    // selectionchange fires for every step of a handle drag: one read per frame keeps the menu on the handle.
    let frame: number | null = null;
    // A mouse drag that is still building its selection gets its menu once the button is released.
    let mouseHeld = false;
    const update = () => {
      frame = null;
      if (!pressingRef.current) setSelected(mouseHeld ? null : readSelection());
    };
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(update);
    };
    const onPointer = (event: PointerEvent) => {
      if (event.type === "pointerdown") {
        if (event.pointerType === "mouse" && event.button === 0) mouseHeld = true;
        return;
      }
      const dragEnded = mouseHeld;
      mouseHeld = false;
      // Re-read only when a drag or a press on the menu itself has just ended.
      if (dragEnded || pressingRef.current) {
        pressingRef.current = false;
        schedule();
      }
    };
    document.addEventListener("selectionchange", schedule);
    // Scrolling (a streaming reply follows the bottom) and a resized viewport (keyboard, rotation) move the
    // selection: the menu follows it.
    document.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("pointerup", onPointer, true);
    window.addEventListener("pointercancel", onPointer, true);
    return () => {
      document.removeEventListener("selectionchange", schedule);
      document.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("pointerup", onPointer, true);
      window.removeEventListener("pointercancel", onPointer, true);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [readSelection]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu || !selected) return;
    // The visual viewport, so a pinched-in page still keeps the menu in sight.
    const view = window.visualViewport;
    const viewLeft = (view?.offsetLeft ?? 0) + VIEWPORT_MARGIN;
    const viewTop = (view?.offsetTop ?? 0) + VIEWPORT_MARGIN;
    const viewRight = viewLeft + (view?.width ?? window.innerWidth) - 2 * VIEWPORT_MARGIN;
    const viewBottom = viewTop + (view?.height ?? window.innerHeight) - 2 * VIEWPORT_MARGIN;
    const left = Math.min(Math.max(selected.centerX - menu.offsetWidth / 2, viewLeft), viewRight - menu.offsetWidth);
    // Below the selection: a touch browser floats its own Copy/Share bar above it.
    const below = selected.bottom + (window.matchMedia("(pointer: coarse)").matches ? HANDLE_CLEARANCE : VIEWPORT_MARGIN);
    const top = Math.min(below, viewBottom - menu.offsetHeight);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }, [selected, copied]);

  const addToChat = () => {
    if (!selected) return;
    onAddToChat(selected.text);
    // The quote took the selection's place: the native handles and bar go with it.
    document.getSelection()?.removeAllRanges();
    setSelected(null);
  };
  const copySelection = () => {
    if (selected) copy(selected.text);
  };
  // A pointer acts on release, the touch event that lets the composer take focus. The click that follows a
  // pointer is skipped (detail 1): click is keyboard and assistive activation here.
  const activate = (action: () => void) => ({
    onPointerUp: (event: React.PointerEvent<HTMLButtonElement>) => {
      if (event.button === 0) action();
    },
    onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
      if (event.detail === 0) action();
    },
  });

  if (!selected) return null;
  return createPortal(
    <div
      ref={menuRef}
      className="dropdown-surface selection-menu"
      role="toolbar"
      aria-label={t("selectionMenu.label")}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        pressingRef.current = true;
        // Keep the focus, and with it the selection, where they are.
        event.preventDefault();
      }}
    >
      <button type="button" className="selection-menu-item" {...activate(addToChat)}>
        <MessageSquarePlus size={14} strokeWidth={1.8} aria-hidden="true" />
        {t("selectionMenu.addToChat")}
      </button>
      <button type="button" className="selection-menu-item" {...activate(copySelection)}>
        {copied ? <Check size={14} strokeWidth={2} aria-hidden="true" /> : <Copy size={14} strokeWidth={1.8} aria-hidden="true" />}
        <span aria-live="polite">{copied ? t("messageView.copied") : t("messageView.copy")}</span>
      </button>
    </div>,
    document.body,
  );
}
