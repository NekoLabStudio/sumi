import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: "./wrangler.jsonc",
      },
    }),
  ],
  test: {
    isolate: false,
    testTimeout: 15_000,
    include: ["test/**/*.test.ts"],
    exclude: ["test/standalone-*.test.ts"],
  },
});
