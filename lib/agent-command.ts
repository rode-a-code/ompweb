import { apiErrorResponse, hostOfflineResponse, resolveSessionHostOr404 } from "@/lib/api-utils";
import { startRpcSession, getRpcSession, getRpcSessionKeys, resetAgentToolChainDepth, WebRpcError, type AgentSessionWrapper } from "@/lib/rpc-manager";
import { sessionSpawnTarget } from "@/lib/hosts/session-index";
import { RpcCommandError } from "@/lib/omp/rpc-process";
import { RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { attachUploads, forgetUploads, takeUploads, type OutboxUploadReceipt } from "@/lib/uploads";
import { runOutboxCommand } from "@/lib/message-outbox";
import { readClientMessageIds } from "@/lib/client-message-ids";
import { reconcileOutboxHandoffs } from "@/lib/outbox-handoff";
import type { MessageOrigin } from "@/lib/message-origin";
import type { WebSessionState } from "@/lib/pi-types";

// Commands that ride whatever child is alive and never spawn or replace one:
// keystroke predictions, and the side-question reads/cancel omp-web sends in
// the background (SSE connect, reconcile). Without a live process there is no
// ghost text, no running side question and nothing to cancel, so the reply is
// known without omp. Asking (`btw`) and opening the history start omp first.
export const NO_SPAWN_REPLIES: Record<string, unknown> = {
  predict_word: { suffix: null },
  predict_word_feedback: null,
  get_btw_history: { records: [] },
  btw_cancel: { cancelled: false },
  cancel_subagent: { cancelled: false },
};

/** Commands that never spawn or replace a child, but have no canned success:
 * without a live omp there is no subagent to steer, so the request is refused
 * rather than acknowledged as if it had been delivered. */
const NO_SPAWN_ERRORS: Record<string, { error: string; code: string }> = {
  steer_subagent: { error: "This subagent is no longer running.", code: "subagent_not_running" },
};

/** omp-web's own failures carry a stable code the client can localize; omp's
 * errors stay opaque English text. */
export function commandErrorResponse(error: unknown): Response {
  if (error instanceof RequestBodyTooLargeError) {
    return Response.json({ error: "Agent command is too large", code: "request_too_large" }, { status: 413 });
  }
  if (error instanceof SyntaxError) {
    return Response.json({ error: "Invalid JSON request body", code: "invalid_json" }, { status: 400 });
  }
  // host_offline falls through to apiErrorResponse: 503 {hostOffline: true}.
  if (error instanceof WebRpcError && error.code !== "host_offline") {
    return Response.json({ error: error.message, code: error.code }, { status: error.code === "thinking_level_timeout" ? 504 : 400 });
  }
  if (error instanceof RpcCommandError) {
    return Response.json({ error: error.message, code: error.code ?? "rpc_command_failed" }, { status: 400 });
  }
  return apiErrorResponse(error);
}

/**
 * Whether omp's `error` answering `command` is its `Model not found: <provider>/<id>` for exactly
 * that request (packages/ompweb-runner/src/commands/model.ts of the fork), and `session`'s child
 * may be replaced to cure it: idle by the wrapper's own bookkeeping (no run, dialog or history
 * edit, no unsettled background work or command in flight), idle by omp's live answer (nothing
 * streaming, queued or scheduled), and with a session file its host confirms, so the fresh child
 * resumes the same session (a new chat may have none yet). A legacy child adopted after a restart
 * is not fully known and stays. Any doubt, or a child that cannot answer, is `false`.
 */
async function replaceableForModelSwitch(session: AgentSessionWrapper, command: Record<string, unknown>, error: unknown): Promise<boolean> {
  if (!(error instanceof RpcCommandError && error.command === "set_model" && typeof command.provider === "string" && typeof command.modelId === "string"
    && error.message === `Model not found: ${command.provider}/${command.modelId}`)) {
    return false;
  }
  const idle = () => !session.isRunning() && !session.isEditingHistory() && session.canReplaceAdvisor();
  if ((session.adopted && !session.hostOwnedLifecycle) || !idle()) return false;
  if (!(await sessionSpawnTarget(session.sessionId, session.host).catch(() => null))) return false;
  const state = await session.send({ type: "get_state" }).catch(() => null) as WebSessionState | null;
  const queued = state?.queuedMessages;
  // omp's answer, then the bookkeeping once more: the reads took time, and another tab may have started work in the child since.
  return idle() && state !== null
    && state.isStreaming === false && state.isCompacting === false && state.isPromptRunning === false && state.isBashRunning === false
    && state.queuedMessageCount === 0 && (queued?.steering.length ?? 0) === 0 && (queued?.followUp.length ?? 0) === 0
    && (state.scheduledPrompts?.length ?? 0) === 0;
}

/** Commands that carry a message into the conversation. */
const HUMAN_MESSAGE_COMMANDS = new Set(["prompt", "steer", "follow_up"]);

declare global {
  var __ompSendFences: Map<string, Promise<void>> | undefined;
}

// globalThis, like the rpc-manager registry: survives a `bun --hot` re-evaluation.
function sendFences(): Map<string, Promise<void>> {
  return (globalThis.__ompSendFences ??= new Map());
}

/** Everything POST /api/agent/[id] does once the body is parsed; shared with
 * the browser socket. `owner`: the caller's web session (lib/web-auth.ts
 * `requestOwner`), whose uploads a prompt may attach. Never throws: failures
 * become `commandErrorResponse`. */
export async function runAgentCommand(id: string, body: unknown, advisor: boolean, owner: string, trustedUploads?: OutboxUploadReceipt[], trustedOrigin?: MessageOrigin): Promise<Response> {
  let release = () => {}; // frees this command's send fence; idempotent
  try {
    const command = body as { type?: unknown; [key: string]: unknown } | null;
    if (typeof command?.type !== "string" || !command.type.trim()) {
      return Response.json({ error: "command type is required", code: "command_type_required" }, { status: 400 });
    }
    const type = command.type;
    if (command.origin !== undefined) {
      return Response.json({ error: "Message origin is server-owned.", code: "origin_not_allowed" }, { status: 400 });
    }
    // Held messages: stored and answered here; the outbox's dispatcher sends them to omp (lib/message-outbox.ts).
    if (type === "outbox_add" || type === "outbox_remove" || type === "outbox_scope") return await runOutboxCommand(id, command, advisor, owner);
    if (type === "get_client_message_status") {
      const ids = readClientMessageIds(command.clientMessageIds);
      if (!ids) return Response.json({ error: "clientMessageIds must contain 1 to 32 unique valid IDs", code: "invalid_client_message_ids" }, { status: 400 });
      return Response.json({ success: true, data: await reconcileOutboxHandoffs(id, ids) });
    }
    // Attached files go to the session's host first; nothing reaches omp when one fails (spec U3).
    const uploads = takeUploads(command, owner, trustedUploads);
    // Hold later wrapper selection as well as dispatch behind attachment preparation, so an
    // advisor toggle cannot replace the child and a Stop cannot overtake the preparing prompt.
    // A moved session answers to several ids: a command through any of them waits.
    const held = getRpcSessionKeys(id).flatMap((key) => sendFences().get(key) ?? []);
    const prior = held.length ? Promise.all(held).then(() => {}) : undefined;
    const startsRun = type === "prompt" && command.streamingBehavior === undefined;
    if (uploads || startsRun) {
      const gate = new Promise<void>((resolve) => (release = resolve));
      const fence = prior ? prior.then(() => gate) : gate;
      sendFences().set(id, fence);
      void fence.then(() => {
        if (sendFences().get(id) === fence) sendFences().delete(id);
      });
    }
    if (prior) await prior;
    // A message with no server-authored origin was written by a person (#591): it ends the
    // agent-tool chain the session was part of. Only once omp accepted it; a refusal changes nothing.
    const fromPerson = !trustedOrigin && HUMAN_MESSAGE_COMMANDS.has(type);
    const send = async (session: AgentSessionWrapper) => {
      const options = type === "set_thinking_level" || type === "cycle_thinking_level"
        ? { preserveUnknownDelivery: true, origin: trustedOrigin }
        : trustedOrigin ? { origin: trustedOrigin } : undefined;
      if (!uploads && !startsRun) {
        const result = await session.send(command, options);
        if (fromPerson) resetAgentToolChainDepth(id, session.sessionId);
        return result;
      }
      return session.withPendingCommand(async () => {
        let sending: Promise<unknown>;
        try {
          if (uploads) await attachUploads(uploads.ids, owner, session, command, uploads.receipts);
          if (startsRun) await session.updateBranch(command);
          sending = session.send(command, options);
        } finally {
          release();
        }
        const result = await sending;
        if (uploads) forgetUploads(uploads.ids, owner, uploads.receipts);
        if (fromPerson) resetAgentToolChainDepth(id, session.sessionId);
        return result;
      });
    };

    // Fast path: already-running session. --advisor is a spawn-time flag with
    // no runtime RPC, so a toggle that now differs from the live child's spawn
    // flag must replace an idle child to take effect; busy children keep
    // running and pick the flag up at the next natural respawn.
    const existing = getRpcSession(id);
    let resumeId = id;
    let resumeHost: AgentSessionWrapper["host"] | undefined;
    let staleModels = false;
    const noSpawnError = Object.hasOwn(NO_SPAWN_ERRORS, type) ? NO_SPAWN_ERRORS[type] : undefined;
    const noSpawn = Object.hasOwn(NO_SPAWN_REPLIES, type) || noSpawnError !== undefined;
    if (existing?.isAlive()) {
      if (noSpawn || (existing.adopted && !existing.hostOwnedLifecycle)
        || existing.advisorSpawned === (advisor === true || existing.launchAdvisor === true) || existing.isRunning() || existing.isEditingHistory()) {
        try {
          const result = await send(existing);
          return Response.json({ success: true, data: result });
        } catch (error) {
          // omp loads its credentials and model catalog once, at startup. A child started before
          // the provider was logged in (a terminal `omp auth login`, another tab) keeps answering
          // "Model not found" for that provider's models while the picker, fed by the short-lived
          // utility process, lists them. Only that answer to this exact request, on a child idle
          // beyond doubt, replaces the child, and the fresh one restores the session's own model
          // before it is asked again. A model that really is missing is refused there once more,
          // and that refusal is the answer.
          if (!(await replaceableForModelSwitch(existing, command, error))) throw error;
          staleModels = true;
        }
      }
      // Disposing a child behind a down link would wait for the link to return.
      const offline = hostOfflineResponse(existing.host);
      if (offline) return offline;
      resumeId = existing.sessionId;
      resumeHost = existing.host;
      // A daemon swaps its own child for an advisor change (startRpcSession) but knows no reason to for a
      // model: ask it for a planned stop, which every web app sharing the child sees as one.
      if (staleModels) await existing.destroyAndWait("model-not-found", true);
      else if (!existing.hostOwnedLifecycle) await existing.destroyAndWait("advisor", true);
    }
    if (noSpawn) {
      return noSpawnError
        ? Response.json(noSpawnError, { status: 400 })
        : Response.json({ success: true, data: NO_SPAWN_REPLIES[type] });
    }

    const resolved = resumeHost ? { host: resumeHost } : await resolveSessionHostOr404(resumeId);
    if ("response" in resolved) return resolved.response;
    const { host } = resolved;
    const offline = hostOfflineResponse(host);
    if (offline) return offline;
    const target = await sessionSpawnTarget(resumeId, host);
    if (!target) return Response.json({ error: "Session not found", code: "session_not_found" }, { status: 404 });

    // A cold set_model must reach omp before the saved model is restored:
    // spawning with only --resume lets omp exit on an unrestorable saved
    // model before the RPC below ever runs (#277). Binding the requested
    // model at spawn time skips that restore check. Live children take the
    // fast path above, and any other command keeps the previous spawn behavior.
    // Not for the child a failed switch just replaced: its saved model works, and
    // binding one omp may lack would leave the session with no model at all.
    const spawnModel =
      type === "set_model" && !staleModels &&
      typeof command.provider === "string" &&
      typeof command.modelId === "string" &&
      command.provider.trim() &&
      command.modelId.trim() &&
      !command.provider.startsWith("-") &&
      !command.modelId.startsWith("-") &&
      !/\s/.test(command.provider) &&
      !/\s/.test(command.modelId)
        ? `${command.provider}/${command.modelId}`
        : undefined;

    const { session } = await startRpcSession(id, target.sessionFile, target.cwd, undefined, advisor, target.recordedCwd, spawnModel, host, true);
    // This command inherits the open's preparation lease, so the shared child cannot idle out before it is sent.
    return await session.withPendingCommand(async () => {
      if (spawnModel) {
        // Try the normal RPC first: when it succeeds it also records the new
        // model in the session, so later spawns restore it without an override.
        // But in omp 18.12.6 set_model can fail spuriously with "Model not
        // found" for a catalog model whose provider has no credentials
        // configured, even though the spawn already bound it. In that case the
        // switch itself succeeded — verify from live state and report success
        // rather than a false failure. A mismatch (e.g. an omp without --model
        // precedence) rethrows the RPC error, so a real failure still surfaces.
        try {
          const result = await session.send(command);
          return Response.json({ success: true, data: result });
        } catch (error) {
          const state = (await session.send({ type: "get_state" })) as {
            model?: { id?: unknown; provider?: unknown };
          } | null;
          if (state?.model?.provider === command.provider && state?.model?.id === command.modelId) {
            return Response.json({ success: true, data: { id: command.modelId, provider: command.provider } });
          }
          throw error;
        }
      }
      const result = await send(session);
      return Response.json({ success: true, data: result });
    }, true);
  } catch (error) {
    return commandErrorResponse(error);
  } finally {
    release();
  }
}
