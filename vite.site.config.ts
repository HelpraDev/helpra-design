import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { editorUiCssPlugin } from "./scripts/editor-ui-css.js";

const ZOD_JSON_SCHEMA_NOOP = fileURLToPath(new URL("./src/ui/zod-json-schema-noop.ts", import.meta.url));
const ZOD_JSON_SCHEMA_IMPORT = /\/(?:json-schema-processors|to-json-schema|json-schema-generator)\.js$/;

function stripZodJsonSchema(): Plugin {
  return {
    name: "strip-zod-json-schema",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!importer || !importer.includes("/node_modules/zod/")) return null;
      if (!ZOD_JSON_SCHEMA_IMPORT.test(source)) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved && /\/node_modules\/zod\/v4\/core\/(?:json-schema-processors|to-json-schema|json-schema-generator)\.js$/.test(resolved.id)) {
        return ZOD_JSON_SCHEMA_NOOP;
      }
      return null;
    },
  };
}

export default defineConfig({
  base: "./",
  publicDir: false,
  plugins: [stripZodJsonSchema(), editorUiCssPlugin()],
  resolve: {
    alias: [{
      find: "@helpra/ui/fonts",
      replacement: fileURLToPath(new URL("fonts", import.meta.resolve("@helpra/ui/tokens.css"))),
    }, {
      find: /^\.\/runtime-tooltip-tokens\.js$/,
      replacement: fileURLToPath(new URL("./src/render/runtime-tooltip-tokens.browser.ts", import.meta.url)),
    }, {
      find: /^\.\.?(?:\/agentDeliveryRoutes\.js)$/,
      replacement: fileURLToPath(new URL("./src/sandbox/agentDeliveryRoutes.ts", import.meta.url)),
    }],
  },
  define: {
    "import.meta.env.HELPRA_PUBLIC_SANDBOX": JSON.stringify("true"),
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  build: {
    outDir: "dist/site",
    emptyOutDir: true,
    rolldownOptions: {
      treeshake: {
        // The demo uses local data and does not need unused external catalog schemas.
        moduleSideEffects: (id) => (/\/(?:contracts\/publication\.schemas|ui\/session\.schemas|ui\/external\/project-catalog)\.ts$/.test(id)
          ? false : undefined),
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
