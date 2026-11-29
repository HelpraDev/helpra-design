import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  publicDir: false,
  define: {
    "import.meta.env.HELPRA_PUBLIC_SANDBOX": JSON.stringify("true"),
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  build: {
    outDir: "dist/site",
    emptyOutDir: true,
    rolldownOptions: {
      treeshake: {
        // The sandbox rejects publication metadata. Its service-only schemas have no startup work.
        moduleSideEffects: id => id.endsWith("/contracts/publication.schemas.ts") ? false : undefined,
      },
    },
    lib: {
      entry: fileURLToPath(new URL("./src/sandbox/main.tsx", import.meta.url)),
      name: "HelpraDesignSandbox",
      formats: ["iife"],
      fileName: () => "sandbox.js",
      cssFileName: "sandbox",
    },
  },
});
