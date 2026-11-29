import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDemoProject } from '../../src/project/index.js';

export async function seedTokenEditingSystem() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'design-ds-tokens-'));
  const stateDir = path.join(dir, 'state');
  const dsRoot = path.join(dir, 'helpra-ds');
  const seedProject = path.join(dir, 'seed');
  await createDemoProject(seedProject);
  await cp(path.join(seedProject, 'design-system'), dsRoot, { recursive: true });
  await rm(seedProject, { recursive: true, force: true });

  const systemPath = path.join(dsRoot, 'system.json');
  const system = JSON.parse(await readFile(systemPath, 'utf8')) as Record<string, unknown>;
  system.id = 'system-helpra';
  system.name = 'Helpra DS';
  system.extensions = {
    canonical: { tokens: 'design-system/tokens.json' },
  };
  await writeFile(systemPath, `${JSON.stringify(system, null, 2)}\n`);

  await writeFile(
    path.join(dsRoot, 'tokens.json'),
    `${JSON.stringify(
      {
        name: 'Helpra',
        version: 1,
        color: { tokens: [{ name: 'accent', value: { light: '#C97454', dark: '#D36D57' } }] },
        type: { families: { ui: 'Inter, sans-serif', display: 'Georgia, serif', mono: 'monospace' } },
        spacing: { tokens: [{ name: 'space-4', value: '16px' }] },
        radius: { tokens: [{ name: 'radius-card', value: '13px' }] },
        fontSize: { tokens: [{ name: 'font-size-body', value: '13px' }] },
        fontWeight: { tokens: [{ name: 'font-weight-body', value: '650' }] },
        lineHeight: { tokens: [{ name: 'line-height-body', value: '1.45' }] },
        transition: { tokens: [{ name: 'motion-fast', value: '120ms cubic-bezier(0.2, 0, 0, 1)' }] },
      },
      null,
      2,
    )}\n`,
  );

  await writeFile(
    path.join(dsRoot, 'tokens.css'),
    [
      ':root, [data-theme="light"] {',
      '  --font-ui: Inter, sans-serif;',
      '  --space-4: 16px;',
      '  --radius-card: 13px;',
      '  --font-size-body: 13px;',
      '  --font-weight-body: 650;',
      '  --line-height-body: 1.45;',
      '  --motion-fast: 120ms cubic-bezier(0.2, 0, 0, 1);',
      '  --accent: #c97454;',
      '}',
      '[data-theme="dark"] {',
      '  --accent: #d36d57;',
      '}',
      '',
    ].join('\n'),
  );
  return { dir, stateDir, dsRoot };
}
