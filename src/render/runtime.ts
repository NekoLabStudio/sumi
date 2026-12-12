import { SUMI_RUNTIME_JS } from "./sumi-runtime.js";

export function serveSumiRuntime(): Response {
  return new Response(SUMI_RUNTIME_JS, {
    headers: {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "public, max-age=86400, stale-while-revalidate=604800",
    },
  });
}
