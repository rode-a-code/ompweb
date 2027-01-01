import type { SessionData } from "@/hooks/useAgentSession-stream";
import type { SavedCheck } from "./saved-check";

/** This browser's saved tip view of a session and, for a whole one, its fingerprint. */
export interface SavedCopy {
  data: SessionData;
  check?: SavedCheck;
}

/** `GET /api/sessions/[id]` with `saved`: what it left out because the sent copy holds it. */
export type SavedAnswer = SessionData & { savedCount?: number; savedTree?: true };

/**
 * The whole answer out of one that left rows (and the tree) to the sent copy. Null when the two do not fit together: the
 * caller then asks again without the copy. A completed answer is a new object that reuses the copy's messages, so rows
 * on screen stay; the copy itself is never changed.
 */
export function completeSavedAnswer(answer: SavedAnswer, saved: SavedCopy | null): SessionData | null {
  const { savedCount, savedTree, ...rest } = answer;
  if (savedCount === undefined) return savedTree ? null : answer;
  if (!saved?.check || savedCount !== saved.check.count) return null;
  const copy = saved.data.context;
  const { messages, entryIds } = rest.context;
  if (copy.messages.length !== savedCount || copy.entryIds.length !== savedCount || messages.length !== entryIds.length) return null;
  const ids = [...copy.entryIds, ...entryIds];
  if (new Set(ids).size !== ids.length) return null;
  return {
    ...rest,
    tree: savedTree ? saved.data.tree : rest.tree,
    context: { ...rest.context, messages: [...copy.messages, ...messages], entryIds: ids },
  };
}
