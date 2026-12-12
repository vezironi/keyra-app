import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

// Pure TypeScript under src/lib: node environment, same "@" alias as vite.config.ts.
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
