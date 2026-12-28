import { defineConfig } from "vitest/config";

// Pure-logic tests only: fetch, the clock, the wait and the saved state are all
// injected, so this runs under plain Node with no Workers runtime.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
