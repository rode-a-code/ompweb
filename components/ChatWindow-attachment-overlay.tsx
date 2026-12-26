"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

/**
 * Room the transcript keeps for the attachment chips ChatInput lays over its bottom edge (`data-attachment-layer`,
 * ChatWindow): the strip's measured height, 0 while it shows no chip. The strip wraps and changes with a chip's
 * upload or retry state, so it is measured, not guessed.
 *
 * While `active` is false the composer that owns the chips is hidden (minimized, or an open ask covering it): no
 * layer is handed out (the chips stay inside that hidden composer) and no room is kept over the transcript.
 *
 * `onRoomChange` runs once the new room is in the page and before it is painted: whoever follows the transcript pins
 * it then.
 */
export function useAttachmentOverlay(onRoomChange: () => void, active = true) {
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  const [height, setHeight] = useState(0);
  const heightRef = useRef(0);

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
  }, [active, layer]);

  useLayoutEffect(() => {
    onRoomChange();
  }, [height, onRoomChange]);

  return { layer: active ? layer : null, setLayer, height: active ? height : 0 };
}
