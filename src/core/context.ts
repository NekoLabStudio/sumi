import type { Context } from "hono";
import type { SumiRuntime } from "../ports/index.js";
import type { AuthContext } from "../auth/middleware.js";

export type AppVariables = {
  runtime: SumiRuntime;
  auth?: AuthContext;
};

export type AppEnv = {
  Variables: AppVariables;
};

export type AppContext = Context<AppEnv>;
