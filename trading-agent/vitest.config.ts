import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globals: true,
    testTimeout: 10000,
    // Force NODE_ENV=test so config/env.ts skips the overlay (file or DB)
    // even when invoked from a shell that has NODE_ENV=development set.
    env: { NODE_ENV: "test" },
  },
});
