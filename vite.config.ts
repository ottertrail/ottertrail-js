import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    // tests/openapi.json is a copy of the instance's file, kept as it is.
    ignorePatterns: ["dist/**", "pnpm-lock.yaml", "tests/openapi.json"],
    sortImports: true,
  },
  lint: {
    ignorePatterns: ["dist/**"],
    plugins: ["typescript", "unicorn", "oxc", "import", "node"],
    categories: {
      correctness: "error",
      suspicious: "warn",
    },
    env: { node: true },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "import/no-cycle": "error",
      "typescript/no-floating-promises": "error",
      "typescript/no-misused-promises": "error",
    },
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  pack: {
    entry: ["src/index.ts", "src/cli.ts"],
    format: "esm",
    platform: "node",
    target: "node22",
    dts: true,
    fixedExtension: false,
  },
  test: {
    include: ["tests/*.test.ts"],
    environment: "node",
  },
});
