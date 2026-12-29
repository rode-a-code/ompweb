import { useSyncExternalStore } from "react";
import { sessionCategory, type SessionCategories, type SessionCategory } from "@/lib/session-categories";
import { readSessionCategories, subscribeSessionCategories } from "@/lib/session-category-store";

/** Every category and assignment; re-renders on each change. */
export function useSessionCategories(): SessionCategories {
  return useSyncExternalStore(subscribeSessionCategories, readSessionCategories, readSessionCategories);
}

/** One session's category; re-renders only when that changes. */
export function useSessionCategory(sessionId: string): SessionCategory | undefined {
  const read = () => sessionCategory(readSessionCategories(), sessionId);
  return useSyncExternalStore(subscribeSessionCategories, read, read);
}

/** The category list; re-renders only when the list changes. */
export function useSessionCategoryList(): readonly SessionCategory[] {
  const read = () => readSessionCategories().categories;
  return useSyncExternalStore(subscribeSessionCategories, read, read);
}
