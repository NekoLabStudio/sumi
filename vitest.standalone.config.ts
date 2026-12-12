import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const standaloneSetup = fileURLToPath(new URL("./test/setup.standalone.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^\.\/setup(\.js)?$/,
        replacement: standaloneSetup,
      },
    ],
  },
  test: {
    environment: "node",
    testTimeout: 15_000,
    include: ["test/**/*.test.ts"],
  },
});
