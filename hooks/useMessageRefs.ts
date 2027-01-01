"use client";

import { useRef, type RefObject } from "react";

/** Stable array of refs for the rendered message rows; grows and shrinks with `count` without reallocating. */
export function useMessageRefs(count: number): RefObject<(HTMLDivElement | null)[]> {
  const refs = useRef<(HTMLDivElement | null)[]>([]);
  const prevCount = useRef(0);
  if (prevCount.current !== count) {
    prevCount.current = count;
    refs.current = refs.current.slice(0, count);
  }
  return refs;
}
