"use client";

import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { AT_BOTTOM_PX } from "@/lib/chat-lazy-load";

/**
 * Room the transcript keeps for the attachment chips ChatInput lays over its bottom edge (`data-attachment-layer`,
 * ChatWindow): the strip's measured height, 0 while it shows no chip. The strip wraps and changes with a chip's
 * upload or retry state, so it is measured, not guessed.
 *
 * While `active` is false the composer that owns the chips is hidden (minimized, or an open ask covering it): no
 * layer is handed out (the chips stay inside that hidden composer) and no room is kept over the transcript.
 *
 * A reader at the bottom of the transcript stays there when the strip appears, changes or goes; one reading higher
 * up is not moved.
 */
export function useAttachmentOverlay(scrollContainerRef: RefObject<HTMLDivElement | null>, active = true) {
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  const [height, setHeight] = useState(0);
  const heightRef = useRef(0);
  // Set when the strip changed under a reader at the bottom; the next commit of the room re-pins them.
  const pinRef = useRef(false);

  useLayoutEffect(() => {
    if (!active || layer === null) {
      if (heightRef.current !== 0) {
        heightRef.current = 0;
        setHeight(0);
      }
      return;
    }
    const measure = () => {
      const next = Math.ceil(layer.getBoundingClientRect().height);
      if (next === heightRef.current) return;
      // Judged before the room changes, so "at the bottom" is what the reader sees now.
      const scroller = scrollContainerRef.current;
      pinRef.current = scroller !== null && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - AT_BOTTOM_PX;
      heightRef.current = next;
      setHeight(next);
    };
    const observer = new ResizeObserver(() => {
      // Committed before the browser paints the changed strip, so the transcript's room moves with it.
      flushSync(measure);
    });
    observer.observe(layer);
    measure();
    return () => observer.disconnect();
  }, [active, layer, scrollContainerRef]);

  useLayoutEffect(() => {
    if (!pinRef.current) return;
    pinRef.current = false;
    const scroller = scrollContainerRef.current;
    if (scroller !== null) scroller.scrollTop = scroller.scrollHeight;
  }, [height, scrollContainerRef]);

  return { layer: active ? layer : null, setLayer, height: active ? height : 0 };
}
