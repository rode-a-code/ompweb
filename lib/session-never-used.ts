import type { SessionInfo } from "./types";

/** A session opened a moment ago may still get its first message. */
const FRESH_MS = 60 * 60_000;

/** True for a session nobody wrote in: no message, no name, untouched for an hour. */
export function sessionNeverUsed(session: Pick<SessionInfo, "firstMessage" | "messageCount" | "name" | "modified">, now: number): boolean {
  return session.messageCount === 0
    && !session.name
    && session.firstMessage === "(no messages)"
    && now - new Date(session.modified).getTime() > FRESH_MS;
}
