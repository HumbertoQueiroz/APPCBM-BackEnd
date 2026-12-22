import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/tests/**/*.test.ts"],
    setupFiles: ["src/tests/setup.ts"],
    // Os testes compartilham um banco: um arquivo por vez
    fileParallelism: false,
    hookTimeout: 30000,
    testTimeout: 30000,
  },
});
