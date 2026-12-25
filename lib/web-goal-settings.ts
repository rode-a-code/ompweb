/**
 * omp's global `goal.continuationModes`: with `rpc` in it, omp starts the next goal turn by
 * itself in ompweb's sessions. A running omp reloads the file, so a change applies at once.
 */

/** omp's default when config.yml does not set it. */
const DEFAULT_MODES = ["interactive"];
/** A running omp polls config.yml every 500 ms and reloads 200 ms later; RPC cannot say when it has. */
const PICKUP_MS = 1_200;

/** Resolves once every write made from this tab has had time to reach a running omp. */
let pickedUp: Promise<void> = Promise.resolve();

export function goalContinuationSettled(): Promise<void> {
  return pickedUp;
}

async function request(init?: RequestInit): Promise<{ settings?: { goal?: { continuationModes?: string[] } } }> {
  const response = await fetch("/api/omp-settings", { cache: "no-store", ...init });
  const body = await response.json() as { settings?: { goal?: { continuationModes?: string[] } }; error?: string };
  if (!response.ok || body.error) throw new Error(body.error ?? `HTTP ${response.status}`);
  return body;
}

async function readModes(): Promise<string[]> {
  return (await request()).settings?.goal?.continuationModes ?? DEFAULT_MODES;
}

export async function readGoalContinuation(): Promise<boolean> {
  return (await readModes()).includes("rpc");
}

/** Adds or removes `rpc`, keeping the other modes. Writes run one after another. */
export function writeGoalContinuation(on: boolean): Promise<void> {
  const write = pickedUp.then(async () => {
    const others = (await readModes()).filter((mode) => mode !== "rpc");
    await request({
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings: { goal: { continuationModes: on ? [...others, "rpc"] : others } } }),
    });
  });
  pickedUp = write.then(() => new Promise<void>((resolve) => setTimeout(resolve, PICKUP_MS)), () => {});
  return write;
}
