import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false,
    env: {
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://dev:dev@localhost:5432/docchat_test",
      NODE_ENV: "test",
      AI_PROVIDER: "mock", JWT_SECRET: "test-secret", EMBEDDING_DIMS: "256" },
  },
});
