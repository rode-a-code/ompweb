const TRUTHY_ENV_VALUES = ["1", "true", "yes", "on"];

export const DISABLE_AUTOUPDATE_ENV_VAR = "OMP_WEB_DISABLE_AUTOUPDATE";

/** Whether update checks and in-app self-update are disabled for this process. */
export function isUpdateDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[DISABLE_AUTOUPDATE_ENV_VAR];
  return typeof value === "string" && TRUTHY_ENV_VALUES.includes(value.trim().toLowerCase());
}

/** Set by the launchers along with their own default for the variable above: that default is about ompweb's npm updater,
 *  and omp's runner builds do not come from npm. */
export const ALLOW_OMP_UPDATE_ENV_VAR = "OMP_WEB_ALLOW_OMP_UPDATE";

/** Whether "Update omp" is off too: only when whoever started ompweb disabled updates. */
export function isOmpUpdateDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isUpdateDisabled(env) && env[ALLOW_OMP_UPDATE_ENV_VAR] !== "1";
}
