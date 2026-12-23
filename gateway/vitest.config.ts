import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Strips every SHOTOKU_* variable, so no test touches the real ledger or bot.
    setupFiles: ["../test/isolate-env.ts"],
  },
});
