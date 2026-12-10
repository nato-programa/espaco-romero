import { NeonRepository } from "../../src/db-neon.ts";
import { handleApiRequest } from "../../src/router.ts";
import { Env } from "../../src/types.ts";

export const onRequest: PagesFunction<Env> = async (context) => {
  const repo = new NeonRepository(context.env.DATABASE_URL);
  return await handleApiRequest(context.request, {
    env: context.env,
    repo,
  });
};
