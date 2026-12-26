import { AT_BOTTOM_PX } from "./chat-lazy-load";

/** Whether the chat follows new output, and where the scroller was when that was last decided. */
export interface FollowState {
  following: boolean;
  top: number;
}

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function distanceFromBottom({ scrollTop, scrollHeight, clientHeight }: ScrollMetrics): number {
  return scrollHeight - scrollTop - clientHeight;
}

/**
 * Only the reader's own scrolling stops or resumes following: up and away from the end stops it, down to within
 * `AT_BOTTOM_PX` of the end resumes it. The browser moving the position when content shrinks changes nothing.
 */
export function followAfterScroll(state: FollowState, metrics: ScrollMetrics, byReader: boolean): FollowState {
  const top = metrics.scrollTop;
  let { following } = state;
  if (byReader) {
    const distance = distanceFromBottom(metrics);
    if (top < state.top - 0.5 && distance > 1) following = false;
    else if (top > state.top + 0.5 && distance <= AT_BOTTOM_PX) following = true;
  }
  return { following, top };
}

/**
 * A change of height can put a reader who had left back at the end: content that shrank there (a row they closed, a
 * keyboard that went away), or a chat that cannot scroll at all. `previousRange` is how far it could scroll before.
 */
export function followAfterResize(state: FollowState, metrics: ScrollMetrics, previousRange: number): FollowState {
  const range = metrics.scrollHeight - metrics.clientHeight;
  if (state.following || distanceFromBottom(metrics) > AT_BOTTOM_PX || (range >= previousRange && range > 0)) return state;
  return { following: true, top: metrics.scrollTop };
}
