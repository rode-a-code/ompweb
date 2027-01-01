// Generation counter of the cached cross-host session/project lists, shared without importing the hub so pool
// saving (lib/hosts/pools.ts) can invalidate lock/level indexes that depend on pool bindings.
declare global {
  var __ompSessionIndexGeneration: number | undefined;
}

export function bumpSessionIndexGeneration(): void {
  globalThis.__ompSessionIndexGeneration = (globalThis.__ompSessionIndexGeneration ?? 0) + 1;
}

/** Changes whenever any host's cached session or project list changes, or pools are saved. */
export function sessionIndexGeneration(): number {
  return globalThis.__ompSessionIndexGeneration ?? 0;
}
