import { defineConfig } from "vitest/config";

export default defineConfig({
  define: {
    __VEYRA_DEMO_MODE__: true,
    __VEYRA_DATA_MODE__: JSON.stringify("sample"),
  },
  test: {
    environment: "jsdom",
    globals: false,
    setupFiles: ["./vitest.setup.ts"],
    include: [
      "packages/*/src/**/*.test.{ts,tsx}",
      "services/*/src/**/*.test.{ts,tsx}",
      "apps/admin/src/**/*.test.{ts,tsx}",
      "apps/refund-agent/src/**/*.test.{ts,tsx}",
      "tests/smoke/*.test.ts",
    ],
    css: {
      modules: {
        classNameStrategy: "non-scoped",
      },
    },
  },
});
