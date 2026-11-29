import { resolveComponentAlias } from '../project/component-aliases.js';
import { resolveModuleMember } from '../project/module-resolution.js';
import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import lucidePackage from 'lucide-react/package.json' with { type: 'json' };
import { build, type Plugin } from 'vite';
import { DesignError, relativePathSchema } from '../contracts/common.js';
import { COMPONENT_BARREL, COMPONENT_LIBRARY } from '../project/component-library.js';
import { isForbiddenSourcePath } from '../project/paths.js';
import { CONTROLLED_MODULES } from './module-policy.constants.js';

export interface ViteBuildParams {
  readonly inputRoot: string;
  readonly outDir: string;
  readonly entryFile: string;
  readonly componentDirs?: readonly string[];
  readonly importSpecifier?: string;
  readonly inputKeys: readonly string[];
  readonly designSystemRoot?: string;
}

const require = createRequire(import.meta.url);
const packageRoot = (name: string): string => path.dirname(realpathSync(require.resolve(`${name}/package.json`)));
const lucideRoot = packageRoot('lucide-react');
const dependencyRoots = [packageRoot('react'), packageRoot('react-dom'), packageRoot('scheduler'), lucideRoot];
const inside = (root: string, file: string): boolean => file === root || file.startsWith(root + path.sep);
const permitted = (file: string): boolean => relativePathSchema.safeParse(file).success && !isForbiddenSourcePath(file);

function guardPlugin(
  inputRoot: string,
  inputKeys: ReadonlySet<string>,
  onError: (code: string, message: string) => void,
  designSystemRoot?: string,
  componentDirs?: readonly string[],
  importSpecifier = COMPONENT_LIBRARY,
): Plugin {
  const allowedRoots = designSystemRoot ? [...dependencyRoots, designSystemRoot] : dependencyRoots;
  const fail = (code: string, message: string): never => {
    onError(code, message);
    throw new DesignError(code, message);
  };
  return {
    name: 'helpra-closed-inputs',
    enforce: 'pre',
    resolveId(source) {
      if (source.startsWith('\0')) return null;
      if (/^(?:https?:|file:|node:|\/\/)/i.test(source)) fail('forbidden_path', 'External or host module import is not supported');
      if (source === importSpecifier || source === COMPONENT_LIBRARY) {
        if (!inputKeys.has(COMPONENT_BARREL)) fail('missing_reference', 'Shared library entry is outside the verified closure');
        return path.join(inputRoot, COMPONENT_BARREL);
      }
      const alias = resolveComponentAlias(source, componentDirs);
      if (alias) {
        const member = resolveModuleMember(alias, inputKeys);
        if (!member) return fail('missing_reference', 'Project component is outside the verified closure');
        return path.join(inputRoot, member);
      }
      if (source === 'lucide-react') return path.join(lucideRoot, lucidePackage.module);
      if (!source.startsWith('.') && !source.startsWith('/') && !CONTROLLED_MODULES.has(source)) fail('unresolved_dependency', `Dependency ${source} is not in the controlled renderer`);
      if (CONTROLLED_MODULES.has(source)) return require.resolve(source);
      return null;
    },
    async load(id) {
      if (id.startsWith('\0')) return null;
      const file = id.split('?')[0];
      if (!file || !path.isAbsolute(file)) return null;
      const resolved = await realpath(file);
      if (!inside(inputRoot, resolved) && !allowedRoots.some((root) => inside(root, resolved))) fail('path_outside_root', 'Build import escaped immutable inputs');
      if (inside(inputRoot, resolved) && !permitted(path.relative(inputRoot, resolved).split(path.sep).join('/'))) fail('forbidden_path', 'Build import is private');
      if (designSystemRoot && inside(designSystemRoot, resolved) && !permitted(path.relative(designSystemRoot, resolved).split(path.sep).join('/'))) fail('forbidden_path', 'Design system build import is private');
      return null;
    },
  };
}

export async function executeViteBuild(params: ViteBuildParams): Promise<void> {
  const keys = new Set(params.inputKeys);
  let guardError: { code: string; message: string } | undefined;
  try {
    await build({
      root: params.inputRoot,
      configFile: false,
      mode: 'production',
      envDir: false,
      envPrefix: [],
      publicDir: false,
      base: './',
      logLevel: 'silent',
      clearScreen: false,
      plugins: [guardPlugin(params.inputRoot, keys, (code, message) => { guardError ??= { code, message }; }, params.designSystemRoot, params.componentDirs, params.importSpecifier)],
      resolve: { preserveSymlinks: false },
      css: { transformer: 'lightningcss', postcss: { plugins: [] } },
      define: { 'process.env.NODE_ENV': '"production"' },
      oxc: { jsx: { runtime: 'automatic', importSource: 'react', development: false } },
      build: {
        modulePreload: false,
        outDir: params.outDir,
        emptyOutDir: true,
        sourcemap: false,
        minify: false,
        assetsInlineLimit: 0,
        cssCodeSplit: false,
        reportCompressedSize: false,
        rolldownOptions: { input: path.join(params.inputRoot, params.entryFile) },
      },
    });
  } catch (error) {
    if (guardError) throw new DesignError(guardError.code, guardError.message);
    throw error;
  }
}
