import { foldedHostProjectKey } from "./project-ordering";
import { workspaceKeyOf } from "./workspace-memory";

/** What a session row, a workspace row or a live session says about where it lives. */
export interface MarkedPlace {
  hostId?: string;
  cwd?: string;
  path?: string;
  projectRoot?: string;
  projectKey?: string;
  poolId?: string;
  projectId?: string;
}

/**
 * The keys a per-workspace mark (notification level, protection) of this place is found under: the key the sidebar
 * groups by first (a new mark is stored under it), then the plain folder key of a pool project, so a workspace keeps
 * its marks when it joins a pool. Empty when the place is unknown.
 */
export function workspaceMarkKeys(place: MarkedPlace): string[] {
  const keys: string[] = [];
  const grouped = workspaceKeyOf(place);
  if (grouped) keys.push(foldedHostProjectKey(place.hostId, grouped));
  if (place.poolId) {
    const folder = place.projectRoot || place.cwd || place.path;
    if (folder && !folder.startsWith("pool:")) {
      const key = foldedHostProjectKey(place.hostId, folder);
      if (!keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}
