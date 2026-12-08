import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export async function writeSharedPackageFixture(root: string, registry: string) {
  const rootPath = join(root, 'shared-helpra-ui');
  const button = join(rootPath, 'src/primitives/button/index.tsx');
  const sources = {
    'package.json': JSON.stringify({ name: '@helpra/ui', version: '0.1.0', exports: {
      './primitives': './dist/primitives/index.js', './workspace': './dist/workspace/index.js',
      './patterns': './dist/patterns/index.js', './tokens': './dist/tokens/index.js',
    } }),
    'src/primitives/index.ts': 'export * from "./button/index.js"; export { Helper } from "./format.js";',
    'src/primitives/button/index.tsx': 'export const Button = () => <button>Before</button>; export interface ButtonProps {}',
    'src/primitives/format.ts': 'export const Helper = () => "";',
    'src/workspace/index.ts': 'export { Shell as AppShell } from "./shell.js";',
    'src/workspace/shell.tsx': 'export const Shell = () => <main />;',
    'src/patterns/index.ts': 'export * from "./card.js";',
    'src/patterns/card.tsx': 'export const ApprovalCard = () => <article />;',
    'src/tokens/index.ts': 'export const themes = ["light", "dark"];',
  };
  for (const [relative, content] of Object.entries(sources)) {
    const filename = join(rootPath, relative);
    await mkdir(dirname(filename), { recursive: true });
    await writeFile(filename, content);
  }
  await mkdir(registry, { recursive: true });
  await writeFile(join(registry, 'shared-packages.json'), JSON.stringify({
    schemaVersion: 1, sources: [{ sourceId: 'helpra-ui', rootPath, packageName: '@helpra/ui', sourceDir: 'src' }],
  }));
  return { button, rootPath };
}
