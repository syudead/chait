import type { Env } from "./shared/env";

/** MVP は1ワークスペース。 */
export const room = (env: Env) => env.WORKSPACE.get(env.WORKSPACE.idFromName("default"));
