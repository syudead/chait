import type { Env } from "./shared/env";

/** 質問も登録も、すべて1つの Durable Object に置く。 */
export const room = (env: Env) => env.WORKSPACE.get(env.WORKSPACE.idFromName("default"));
