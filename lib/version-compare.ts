// Pure semver ordering: browser-importable (Settings' cluster rules use it), no node:* modules.

function parseVersion(version: string): { parts: number[]; prerelease: string } | null {
  const match = version.match(/^v?(\d+)\.(\d+)\.(\d+)(-.+)?$/);
  if (!match) return null;
  return { parts: match.slice(1, 4).map(Number), prerelease: match[4]?.slice(1) ?? "" };
}

/** Semver's prerelease order (`rode.9` < `rode.10`): numbers by value and below words, a longer list above its prefix. */
function isNewerPrerelease(available: string, current: string): boolean {
  const left = available.split("."), right = current.split(".");
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index], b = right[index];
    if (b === undefined) return true;
    if (a === b) continue;
    const aNumeric = /^\d+$/.test(a), bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) return Number(a) > Number(b);
    return aNumeric === bNumeric ? a > b : bNumeric;
  }
  return false;
}

export function isNewerVersion(availableVersion: string, currentVersion: string): boolean {
  const available = parseVersion(availableVersion);
  const current = parseVersion(currentVersion);
  if (!available || !current) return false;

  for (let index = 0; index < available.parts.length; index += 1) {
    if (available.parts[index] !== current.parts[index]) {
      return available.parts[index] > current.parts[index];
    }
  }
  if (!available.prerelease || !current.prerelease) return !available.prerelease && Boolean(current.prerelease);
  return isNewerPrerelease(available.prerelease, current.prerelease);
}
