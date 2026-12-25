import { execFile } from "child_process";
import { randomUUID } from "crypto";
import { resolveOmpBin, wrapWindowsScript } from "./omp/omp-cli";
import { createChildProcessEnvironment } from "./project-command-env";
import type { ProviderSavedResets } from "./provider-usage-types";
import { isRecord } from "./type-guards";

/** Quota resets of a Z.AI GLM Coding Plan. omp does not know them; these are the calls behind the usage page on z.ai,
 * which take the plan's API key. */
const RESETS_URL = "https://api.z.ai/api/biz/customer-package-reset";
const TARGET_TYPE = "PERSONAL";
const TOKEN_TIMEOUT_MS = 15_000;
const LIST_TIMEOUT_MS = 10_000;
const USE_TIMEOUT_MS = 30_000;
/** How long the new limits take to show after a reset, as z.ai's own page waits. */
const SETTLE_MS = 2_000;

const KINDS = [
  { type: "FIVE_HOUR", source: "fiveHourResets", title: "5-hour limit reset", clears: ["5h"] },
  // A weekly reset refills the 5-hour limit too.
  { type: "WEEK", source: "weekResets", title: "Weekly limit reset", clears: ["5h", "7d"] },
] as const;

/** One unused reset. `id` names it in a claim. */
export interface ZaiReset {
  id: string;
  type: (typeof KINDS)[number]["type"];
  recordId: number | string;
  grantType?: string;
  expiresAt?: number;
}

/** What Z.AI answered a claim with, when it was not a yes. */
export class ZaiResetRefused extends Error {}

/** The plan's key from omp's credential store. Errors never carry omp's output, which could hold the key. */
function planKey(): Promise<string> {
  const bin = resolveOmpBin();
  if (!bin) return Promise.reject(new Error("omp was not found"));
  const target = wrapWindowsScript(bin, ["token", "zai"]);
  return new Promise((resolve, reject) => {
    execFile(target.file, target.args, { timeout: TOKEN_TIMEOUT_MS, windowsHide: true, env: createChildProcessEnvironment() }, (error, stdout) => {
      const key = stdout.trim();
      if (error || !key) reject(new Error("omp has no Z.AI key"));
      else resolve(key);
    });
  });
}

async function request(path: string, key: string, timeout: number, body?: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${RESETS_URL}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${key}`, "accept-language": "en", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
  });
  const answer: unknown = await response.json();
  if (!isRecord(answer)) throw new Error("Z.AI returned an invalid response");
  return answer;
}

function parseResets(data: unknown): ZaiReset[] {
  if (!isRecord(data)) throw new Error("Z.AI returned an invalid response");
  return KINDS.flatMap(({ type, source }) => {
    const rows = data[source];
    return (Array.isArray(rows) ? rows : []).flatMap((row): ZaiReset[] => {
      if (!isRecord(row) || row.available !== true || (typeof row.recordId !== "number" && typeof row.recordId !== "string")) return [];
      // Z.AI names no zone; its times are Beijing's.
      const expiresAt = typeof row.expireTime === "string" ? Date.parse(`${row.expireTime.replace(" ", "T")}+08:00`) : NaN;
      return [{
        id: `${type}:${row.recordId}`,
        type,
        recordId: row.recordId,
        ...(typeof row.grantType === "string" ? { grantType: row.grantType } : {}),
        ...(Number.isNaN(expiresAt) ? {} : { expiresAt }),
      }];
    }).sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  });
}

async function list(key: string): Promise<ZaiReset[]> {
  const answer = await request(`list?targetType=${TARGET_TYPE}`, key, LIST_TIMEOUT_MS);
  if (answer.code !== 200) throw new Error("Z.AI did not list the resets");
  return parseResets(answer.data);
}

/** The plan's unused resets, soonest to expire first within each kind. */
export async function listZaiResets(): Promise<ZaiReset[]> {
  return list(await planKey());
}

/** The resets by kind, since each kind is spent by itself: the next of a kind is the one that expires first. */
export function zaiSavedResets(resets: readonly ZaiReset[], credentialId: unknown): ProviderSavedResets[] {
  return KINDS.flatMap(({ type, title, clears }) => {
    const held = resets.filter((reset) => reset.type === type);
    if (held.length === 0) return [];
    return [{
      available: held.length,
      claimable: held.length,
      ...(Number.isSafeInteger(credentialId) ? { credentialId: credentialId as number } : {}),
      creditId: held[0].id,
      title,
      clears: [...clears],
      ...(held[0].expiresAt === undefined ? {} : { expiresAt: held[0].expiresAt, nextExpiresAt: held[0].expiresAt }),
    }];
  });
}

/** Spend one listed reset. Throws ZaiResetRefused when Z.AI said no; any other error leaves the outcome unknown. */
export async function spendZaiReset(reset: ZaiReset): Promise<string> {
  const key = await planKey().catch(() => { throw new ZaiResetRefused("omp has no Z.AI key, so nothing was spent."); });
  const answer = await request("use", key, USE_TIMEOUT_MS, {
    targetType: TARGET_TYPE, resetType: reset.type, recordId: reset.recordId, requestId: randomUUID(), grantType: reset.grantType,
  });
  if (answer.code !== 200 || answer.success !== true) {
    throw new ZaiResetRefused(typeof answer.msg === "string" && answer.msg ? `Z.AI: ${answer.msg}` : "Z.AI did not use the reset.");
  }
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  return KINDS.find((kind) => kind.type === reset.type)!.title;
}
