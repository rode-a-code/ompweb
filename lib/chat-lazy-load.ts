/** Rows drawn when a chat opens. Drawing is the largest part of an open on a phone; older rows follow on scrolling up. */
export const INITIAL_VISIBLE_COUNT = 20;
/** Rows added each time the user scrolls up to the oldest drawn one. */
export const VISIBLE_PAGE_SIZE = 50;
/** A reader this close to the end of the chat is at the bottom: new messages and a resized chat area keep them there. */
export const AT_BOTTOM_PX = 24;

export function getVisibleRenderWindow(totalCount: number, visibleCount: number): {
  startIndex: number;
  hasMore: boolean;
} {
  const clampedVisibleCount = Math.min(Math.max(visibleCount, 0), Math.max(totalCount, 0));
  const startIndex = Math.max(0, totalCount - clampedVisibleCount);
  return { startIndex, hasMore: startIndex > 0 };
}

export function getNextVisibleCount(currentVisibleCount: number, pageSize = VISIBLE_PAGE_SIZE): number {
  return currentVisibleCount + pageSize;
}

export function captureScrollDistance(scrollHeight: number, scrollTop: number): number {
  return scrollHeight - scrollTop;
}

export function restoreScrollTop(scrollHeight: number, savedDistance: number): number {
  return Math.max(0, scrollHeight - savedDistance);
}
