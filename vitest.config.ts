import { defineConfig } from "vitest/config";
import path from "path";

const templateRoot = path.resolve(import.meta.dirname);

export default defineConfig({
  root: templateRoot,
  resolve: {
    alias: {
      "@": path.resolve(templateRoot, "src"),
      "@contracts": path.resolve(templateRoot, "contracts"),
      "@db": path.resolve(templateRoot, "db"),
      "@assets": path.resolve(templateRoot, "attached_assets"),
    },
  },
  test: {
    environment: "node",
    // The DAY_SIM suites share one database; run them one file at a time.
    fileParallelism: process.env.DAY_SIM !== "1",
    include: ["api/**/*.test.ts", "api/**/*.spec.ts", "src/**/*.test.ts"],
  },
});
