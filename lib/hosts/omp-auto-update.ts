// "Update omp automatically" (web setting `ompAutoUpdate`): presses each host's "Update omp" button on a timer. The
// install is the button's own: no restart, running sessions keep their omp. No `next/*` or `@/` imports.
import { isOmpUpdateDisabled } from "../update-policy";
import { loadWebServerSettings } from "../web-settings";
import { getHostSoftwareUpdates, listHosts, updateHostSoftware } from "./hub";
import { LOCAL_HOST_ID } from "./registry";

/** The first check waits for the local daemon to have linked. */
const FIRST_CHECK_MS = 2 * 60_000;
const CHECK_EVERY_MS = 6 * 60 * 60_000;

const DEPS = {
  enabled: () => !isOmpUpdateDisabled() && loadWebServerSettings().ompAutoUpdate,
  hostIds: () => [LOCAL_HOST_ID, ...listHosts().map((host) => host.id)],
  check: getHostSoftwareUpdates,
  update: updateHostSoftware,
};

/** Installs the newer omp on every host that offers one now. Does nothing while the setting is off. */
export async function updateOmpOnHosts(deps: typeof DEPS = DEPS): Promise<void> {
  if (!deps.enabled()) return;
  await Promise.all(deps.hostIds().map(async (id) => {
    try {
      const { omp } = await deps.check(id);
      if (omp.canUpdate && omp.availableVersion) await deps.update(id, "omp", omp.availableVersion);
    } catch (error) {
      // An offline or busy host is asked again next time.
      console.warn(`[omp-web] could not auto-update omp on host ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }));
}

export function startOmpAutoUpdate(): void {
  setTimeout(() => void updateOmpOnHosts(), FIRST_CHECK_MS).unref?.();
  setInterval(() => void updateOmpOnHosts(), CHECK_EVERY_MS).unref?.();
}
