// The version the client build stamps into its service worker (scripts/build-client.ts). Pure, so the stamping is
// tested without a build.
import { createHash } from "node:crypto";

/** The placeholder public/sw.js is written with; it is also what marks a worker as served by a development server. */
export const SHELL_VERSION_TOKEN = "__OMPWEB_SHELL_VERSION__";

/**
 * The first 12 hex digits of sha256 over the built index.html and the names of the bundles it loads. A hashed name
 * changes with its content, so any change to the page or the client code is a new worker version with fresh caches,
 * while an unchanged build keeps its version.
 */
export function shellVersion(indexHtml: string, bundleNames: string[]): string {
  return createHash("sha256").update(indexHtml).update("\0").update([...bundleNames].sort().join("\n")).digest("hex").slice(0, 12);
}

/** public/sw.js with its version token replaced. Throws when the token is not there exactly once: a worker without the replaced token caches nothing. */
export function stampServiceWorker(source: string, version: string): string {
  const occurrences = source.split(SHELL_VERSION_TOKEN).length - 1;
  if (occurrences !== 1) throw new Error(`public/sw.js must contain ${SHELL_VERSION_TOKEN} exactly once, found ${occurrences}`);
  return source.replace(SHELL_VERSION_TOKEN, version);
}
