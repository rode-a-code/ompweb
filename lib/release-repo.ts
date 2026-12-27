import packageJson from "../package.json";

/** `owner/name` of the GitHub repository whose releases ship ompweb (binaries, the omp runner): package.json's
 * `repository`, the one place it is named. Loaded by Node/jiti and the compiled binary: no `@/` imports. */
export function releaseRepo(): string {
  const match = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(packageJson.repository?.url ?? "");
  if (!match) throw new Error(`package.json's repository (${packageJson.repository?.url}) is not a GitHub repository`);
  return match[1];
}

/** This fork's release tag of `version`; upstream's `v*` tags are never pushed here (docs/FORK.md). */
export const releaseTag = (version: string): string => `rode-v${version}`;

/** The terminal command that installs the newest release over any install, npm's or bun's. npm 12 refuses a URL without
 * the flag; npm 11 only warns about it. */
export const installCommand = (manager: "npm" | "bun" = "npm"): string =>
  `${manager === "bun" ? "bun add -g" : "npm install -g --allow-remote=all"} https://github.com/${releaseRepo()}/raw/releases/ompweb.tgz`;
