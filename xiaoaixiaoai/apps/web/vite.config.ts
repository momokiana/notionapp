import { defineConfig } from "vite";
import { readFileSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

export default defineConfig({
  base: "./",
  plugins: [react()],
  resolve: {
    alias: {
      "@xiaoaixiaoai/protocol": resolve(__dirname, "../../packages/protocol/src/index.ts"),
    },
  },
  define: { __RELEASE__: JSON.stringify(JSON.parse(readFileSync(resolve(__dirname, "../../package.json"), "utf8")).version) },
  build: {
    manifest: true,
    rollupOptions: {
      preserveEntrySignatures: "strict",
      input: { index: resolve(__dirname, "index.html"), workbench: resolve(__dirname, "src/workbench.tsx") },
      output: { entryFileNames: chunk => chunk.name === "workbench" ? "workbench.js" : "assets/[name]-[hash].js" },
    },
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
  },
});
