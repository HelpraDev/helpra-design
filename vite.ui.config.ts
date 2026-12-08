import { defineConfig, type Plugin } from 'vite';
import { fileURLToPath } from 'node:url';
import { editorUiCssPlugin } from './scripts/editor-ui-css.js';

const EDITOR_CORE_PATTERN =
  /\/src\/ui\/(?:workbenchI18n|localizedCopy|ApiError|api|inFlightDedupe|homeModels|primitives|icons|uiTheme|useScrollFade|usePopover|motion|Toaster|TooltipLayer|CanvasOpening|CanvasLoading|ContextMenu|Brand|HeaderControls|LanguageDropdown|CustomSelect|FolderPathField|publicSandbox|session\.schemas|authStorage|browserUiSession|githubStarPrompt|AccountSkeleton)/;

const ZOD_JSON_SCHEMA_NOOP = fileURLToPath(new URL('./src/ui/zod-json-schema-noop.ts', import.meta.url));
const ZOD_JSON_SCHEMA_IMPORT = /\/(?:json-schema-processors|to-json-schema|json-schema-generator)\.js$/;

function stripZodJsonSchema(): Plugin {
  return {
    name: 'strip-zod-json-schema',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || !importer.includes('/node_modules/zod/')) return null;
      if (!ZOD_JSON_SCHEMA_IMPORT.test(source)) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved && /\/node_modules\/zod\/v4\/core\/(?:json-schema-processors|to-json-schema|json-schema-generator)\.js$/.test(resolved.id)) {
        return ZOD_JSON_SCHEMA_NOOP;
      }
      return null;
    },
  };
}

function createManualChunks(isExternal: boolean) {
  return (id: string): string | undefined => {
    if (id.includes('?raw') || id.includes('?inline')) return undefined;
    if (id.includes('node_modules')) {
      if (
        id.includes('/node_modules/react/') ||
        id.includes('/node_modules/react-dom/') ||
        id.includes('/node_modules/scheduler/') ||
        id.includes('/node_modules/zod/')
      ) {
        return 'vendor';
      }
      if (!isExternal && (id.includes('/node_modules/lucide-react/') || id.includes('/node_modules/@helpra/ui/'))) {
        return 'vendor';
      }
      return undefined;
    }
    if (!isExternal && EDITOR_CORE_PATTERN.test(id)) return 'app-core';
    return undefined;
  };
}

function safeOutputStem(name: string, fallback: string): string {
  // Keep basenames strictly allowlist-safe ([A-Za-z0-9_-], no dots before extension)
  // so external control-http asset serving accepts every emitted chunk and asset.
  return name.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || fallback;
}

export default defineConfig(({ mode }) => {
  const isExternal = mode === 'external';
  return {
    root: fileURLToPath(new URL('./src/ui', import.meta.url)),
    plugins: [stripZodJsonSchema(), editorUiCssPlugin()],
    resolve: { alias: [{
        find: "@helpra/ui/fonts",
        replacement: fileURLToPath(new URL("fonts", import.meta.resolve("@helpra/ui/tokens.css"))),
      }] },
    build: {
      outDir: fileURLToPath(new URL(isExternal ? './dist/external' : './dist/ui', import.meta.url)),
      emptyOutDir: true,
      ...(!isExternal ? { cssCodeSplit: false } : {}),
      rolldownOptions: {
        ...(isExternal ? { input: fileURLToPath(new URL('./src/ui/external.html', import.meta.url)) } : {}),
        output: {
          manualChunks: createManualChunks(isExternal),
          entryFileNames: (chunkInfo) => `assets/${safeOutputStem(chunkInfo.name, 'entry')}-[hash].js`,
          chunkFileNames: (chunkInfo) => `assets/${safeOutputStem(chunkInfo.name, 'chunk')}-[hash].js`,
          assetFileNames: (assetInfo) => {
            const raw = assetInfo.names?.[0] ?? 'asset';
            const dot = raw.lastIndexOf('.');
            const stem = dot > 0 ? raw.slice(0, dot) : raw;
            return `assets/${safeOutputStem(stem, 'asset')}-[hash][extname]`;
          },
        },
      },
      manifest: true,
    },
  };
});
