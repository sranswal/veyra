import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/dist-demo/**",
      "**/dist-live/**",
      "**/node_modules/**",
      ".agents/**",
      "docs/**",
      "test-results/**",
      "playwright-report/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      ecmaVersion: 2022,
      globals: {
        ...globals.browser,
        ...globals.node,
      },
      parserOptions: {
        project: [
          "./packages/contracts/tsconfig.json",
          "./packages/db/tsconfig.json",
          "./packages/provider-adapters/tsconfig.json",
          "./packages/ui/tsconfig.json",
          "./services/gateway/tsconfig.json",
          "./services/trace-worker/tsconfig.json",
          "./services/control-plane/tsconfig.json",
          "./services/eval-runner/tsconfig.json",
          "./services/embedder/tsconfig.json",
          "./apps/refund-agent/tsconfig.json",
          "./apps/admin/tsconfig.json",
          "./tsconfig.eslint.json",
        ],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      "react-hooks": reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      "@typescript-eslint/no-confusing-void-expression": [
        "error",
        { ignoreArrowShorthand: true },
      ],
      "@typescript-eslint/restrict-template-expressions": [
        "error",
        { allowNumber: true, allowBoolean: true },
      ],
    },
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ["apps/admin/src/pages/ActivityPage.tsx"],
    rules: {
      "react-hooks/incompatible-library": "off",
    },
  },
);
