import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => {
  const isLiveMode = mode === "live" || process.env.VITE_API_MODE === "live";
  const enableDemoFixtures =
    !isLiveMode && (mode === "demo" || mode === "development");
  const dataMode: "sample" | "live" | "unconfigured" = isLiveMode
    ? "live"
    : enableDemoFixtures
      ? "sample"
      : "unconfigured";

  const fixturePath = resolve(
    import.meta.dirname,
    "src/data/fixtures/sampleActivity.ts",
  );
  const disabledFixturePath = resolve(
    import.meta.dirname,
    "src/data/fixtures/disabled.ts",
  );
  const controlPlaneTarget =
    process.env.VEYRA_CONTROL_PLANE_URL ?? "http://127.0.0.1:3002";
  const refundAgentTarget =
    process.env.VEYRA_REFUND_AGENT_URL ?? "http://127.0.0.1:3003";

  return {
    plugins: [
      react(),
      {
        name: "veyra-exclude-fixtures-in-production",
        enforce: "pre",
        resolveId(source, importer) {
          if (enableDemoFixtures) {
            return null;
          }
          if (
            importer &&
            (source.includes("fixtures/sampleActivity") ||
              resolve(importer, "..", source).replace(/\.js$/, ".ts") ===
                fixturePath)
          ) {
            return disabledFixturePath;
          }
          return null;
        },
      },
    ],
    define: {
      __VEYRA_DEMO_MODE__: JSON.stringify(enableDemoFixtures),
      __VEYRA_DATA_MODE__: JSON.stringify(dataMode),
    },
    server: {
      port: 5173,
      strictPort: false,
      ...(isLiveMode
        ? {
            proxy: {
              "/api": {
                target: controlPlaneTarget,
                changeOrigin: false,
              },
              "/sandbox/api": {
                target: refundAgentTarget,
                changeOrigin: false,
              },
            },
          }
        : {}),
    },
    preview: {
      port: 4173,
    },
    build: {
      sourcemap: false,
      target: "es2022",
    },
  };
});
