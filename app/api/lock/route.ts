import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import {
  LockError,
  changePin,
  isOwnerUnlocked,
  lockConfigured,
  lockOwner,
  setAutoLockMinutes,
  setSessionProtected,
  setWorkspaceProtected,
  setupPin,
  touchOwner,
  unlockOwner,
} from "@/lib/session-lock";
import { lockStatusFor } from "@/lib/session-lock-view";
import { AUTO_LOCK_CHOICES } from "@/lib/session-lock-types";
import { isRecord } from "@/lib/type-guards";
import { requestOwner } from "@/lib/web-auth";

const MAX_BODY_BYTES = 16 * 1024;
const NO_STORE = { "Cache-Control": "no-store" } as const;

function invalidRequest(message: string): LockError {
  return new LockError("invalid_request", 400, message);
}

function pinOf(body: Record<string, unknown>, field = "pin"): string {
  const value = body[field];
  if (typeof value !== "string") throw new LockError("invalid_pin", 400, "The PIN must be 4 to 12 digits");
  return value;
}

function requireUnlockedOwner(owner: string): void {
  if (!lockConfigured()) throw new LockError("no_pin", 409, "Set a PIN first");
  if (!isOwnerUnlocked(owner)) throw new LockError("session_locked", 423, "Unlock with the PIN first");
}

function lockErrorResponse(error: LockError): Response {
  const body: Record<string, unknown> = { error: error.message, code: error.code };
  const headers: Record<string, string> = { ...NO_STORE };
  if (error.retryAfterMs !== undefined) {
    body.retryAfterMs = error.retryAfterMs;
    if (error.status === 429) headers["Retry-After"] = String(Math.max(1, Math.ceil(error.retryAfterMs / 1000)));
  }
  return Response.json(body, { status: error.status, headers });
}

/** GET /api/lock — the lock status for this browser. */
export async function GET(req: Request) {
  return Response.json(lockStatusFor(requestOwner(req)), { headers: NO_STORE });
}

/** POST /api/lock — setup/unlock/lock/touch/change-pin/auto-lock/protect; never logs the request body. */
export async function POST(req: Request) {
  const owner = requestOwner(req);
  try {
    let body: unknown;
    try {
      body = await parseJsonWithinLimit<unknown>(req, MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return Response.json({ error: "Lock request is too large", code: "invalid_request" }, { status: 413, headers: NO_STORE });
      }
      return Response.json({ error: "Invalid JSON request body", code: "invalid_request" }, { status: 400, headers: NO_STORE });
    }
    if (!isRecord(body) || typeof body.op !== "string") throw invalidRequest("Unknown lock operation");

    switch (body.op) {
      case "setup":
        setupPin(owner, pinOf(body));
        break;
      case "unlock":
        unlockOwner(owner, pinOf(body));
        break;
      case "lock":
        lockOwner(owner);
        break;
      case "touch":
        touchOwner(owner);
        break;
      case "change-pin":
        changePin(owner, pinOf(body), pinOf(body, "next"));
        break;
      case "auto-lock": {
        requireUnlockedOwner(owner);
        const minutes = body.minutes;
        if (minutes !== null && !(typeof minutes === "number" && AUTO_LOCK_CHOICES.includes(minutes))) {
          throw invalidRequest("autoLockMinutes must be one of the offered choices or null");
        }
        setAutoLockMinutes(minutes);
        break;
      }
      case "protect": {
        requireUnlockedOwner(owner);
        if (typeof body.on !== "boolean") throw invalidRequest("on must be a boolean");
        if (Array.isArray(body.workspaces)) {
          if (body.workspaces.length === 0 || body.workspaces.some((key) => typeof key !== "string" || !key)) {
            throw invalidRequest("workspaces must be workspace keys");
          }
          setWorkspaceProtected(body.workspaces as string[], body.on);
        } else if (typeof body.sessionId === "string" && body.sessionId) {
          setSessionProtected(body.sessionId, body.on);
        } else {
          throw invalidRequest("A sessionId or workspaces are required");
        }
        break;
      }
      default:
        throw invalidRequest("Unknown lock operation");
    }
    return Response.json(lockStatusFor(owner), { headers: NO_STORE });
  } catch (error) {
    if (error instanceof LockError) return lockErrorResponse(error);
    console.error(`[omp-web] the lock request failed: ${error instanceof Error ? error.message : String(error)}`);
    return Response.json({ error: "The lock request failed", code: "lock_failed" }, { status: 500, headers: NO_STORE });
  }
}
