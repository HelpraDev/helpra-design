import { mkdir, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { RULE_NAMES } from '../contracts/system.js';
import type { DesignSystemRef, ExternalDesignSystemPin, Manifest } from '../contracts/project.js';
import { seedInitialCanvas } from './initial-canvas.js';
import { DesignError } from '../contracts/common.js';
import { atomicProjectWrite, jsonText } from './paths.js';
import { demoRuleGuidance, helpraTokenFiles } from './demo-design.js';
import { writeDemoFonts } from './demo-fonts.js';
import { demoSources } from './demo-sources.js';
import { seedScreenProject } from './screen-project-seed.js';

export interface CreateSkeletonOptions {
  designSystemRef?: DesignSystemRef;
  designSystemPin?: ExternalDesignSystemPin;
  initialCanvas?: boolean;
  description?: string;
}

const skeletonDescription = new AsyncLocalStorage<string>();
export function withSkeletonDescription<T>(description: string, create: () => Promise<T>): Promise<T> {
  return skeletonDescription.run(description, create);
}

export async function createSkeleton(root: string, name = 'Untitled design', options?: CreateSkeletonOptions): Promise<void> {
  const manifest = await createBaseProject(root, name?.trim() || 'Untitled design', { componentScreens: 1 },
    { ...options, description: options?.description ?? skeletonDescription.getStore() });
  await seedScreenProject(root, { externalDesignSystem: Boolean(options?.designSystemRef) });
  if (options?.initialCanvas) {
    await seedInitialCanvas(root, manifest);
    await atomicProjectWrite(root, 'design.manifest.json', jsonText(manifest));
  }
}

async function createBaseProject(root: string, name: string, extensions?: { componentScreens: 1 }, options?: CreateSkeletonOptions): Promise<Manifest> {
  await mkdir(root, { recursive: true });
  if ((await readdir(root)).length > 0) throw new DesignError('source_conflict', 'Create requires an empty folder; existing files were preserved');
  const manifest: Manifest = { schemaVersion: 1, projectId: `project-${randomUUID()}`, name, ...(options?.description ? { description: options.description } : {}), designSystem: 'design-system/system.json', ...(options?.designSystemRef ? { designSystemRef: options.designSystemRef } : {}), components: 'components', canvases: [], sourceRoots: ['src', 'fixtures'], assetRoots: ['assets'], ...(extensions ? { extensions } : {}) };
  await atomicProjectWrite(root, 'design.manifest.json', jsonText(manifest));
  await atomicProjectWrite(root, 'design.lock.json', jsonText({ schemaVersion: 1, renderer: { name: 'helpra-web', version: '0.1.0' }, tokenProfile: 'dtcg-2025.10-core-v1', dependencies: {}, ...(options?.designSystemPin ? { designSystem: options.designSystemPin } : {}) }));
  for (const directory of ['design-system', 'components', 'canvases', 'src', 'fixtures', 'assets']) await mkdir(`${root}/${directory}`, { recursive: true });
  if (options?.designSystemRef) {
    const repoNote = options.designSystemRef.repo ? `\nRepository: ${options.designSystemRef.repo}\n` : '\n';
    await atomicProjectWrite(root, 'design-system/README.md', `# Shared Design System\n\nThis project references the external design system \`${options.designSystemRef.systemId}\`.${repoNote}`);
  }
  return manifest;
}
export async function createDemoProject(root: string): Promise<void> {
  await createBaseProject(root, 'Helpra Studio');
  const files: Record<string, unknown> = {};
  files['design.manifest.json'] = { schemaVersion: 1, projectId: 'project-helpra-demo', name: 'Helpra Studio', designSystem: 'design-system/system.json', components: 'components', canvases: ['canvases/landing/canvas.json', 'canvases/app/canvas.json', 'canvases/admin/canvas.json'], sourceRoots: ['src', 'fixtures'], assetRoots: ['assets'] };
  const rules = Object.fromEntries(RULE_NAMES.map((name) => [name, { path: `design-system/rules/${name}.md`, status: 'draft' }]));
  files['design-system/system.json'] = { schemaVersion: 1, id: 'system-helpra', name: 'Helpra', tokenProfile: 'dtcg-2025.10-core-v1', tokens: { foundation: 'design-system/tokens/foundation.tokens.json', light: 'design-system/tokens/semantic.light.tokens.json', dark: 'design-system/tokens/semantic.dark.tokens.json' }, extensions: { visualSource: 'Supplied Helpra design-system artifacts: Ee59KdzRHvhhAjY3M2GA5E and 6MjvPPoPJZWyqx88typHp4; reviewed 2026-11-13' }, requiredRoles: ['color.text', 'color.background', 'color.primary', 'color.primaryText', 'color.border'], rules };
  Object.assign(files, helpraTokenFiles);
  files['components/button/component.json'] = { schemaVersion: 1, id: 'component-button', name: 'Button', source: { kind: 'html', path: 'components/button/button.js', exportName: 'DesignButton' }, variants: { primary: { description: 'Primary action', props: { variant: 'primary' } }, secondary: { description: 'Secondary action', props: { variant: 'secondary' } } }, baseComponentIds: [], examples: [{ id: 'example-button', name: 'Landing actions', artboardId: 'artboard-landing-desktop' }], mappingStatus: 'mapped', readme: 'components/button/README.md' };
  files['components/react-button/component.json'] = { schemaVersion: 1, id: 'component-react-button', name: 'React Button', source: { kind: 'react', path: 'components/react-button/Button.tsx', exportName: 'Button' }, variants: { primary: { props: { variant: 'primary' } }, secondary: { props: { variant: 'secondary' } } }, baseComponentIds: ['component-button'], examples: [{ id: 'example-react-button', name: 'Client actions', artboardId: 'artboard-app-desktop' }], mappingStatus: 'mapped', readme: 'components/react-button/README.md' };
  files['components/icon-button/component.json'] = { schemaVersion: 1, id: 'component-icon-button', name: 'Icon button', source: { kind: 'react', path: 'components/icon-button/IconButton.tsx', exportName: 'IconButton' }, variants: { primary: { props: { variant: 'primary' } } }, baseComponentIds: ['component-react-button'], examples: [{ id: 'example-icon-button', name: 'Create with icon', artboardId: 'artboard-app-desktop' }], mappingStatus: 'mapped', readme: 'components/icon-button/README.md' };
  for (const name of ['landing', 'app', 'admin']) {
    const pagePath = `canvases/${name}/pages/main/page.json`;
    files[`canvases/${name}/canvas.json`] = { schemaVersion: 1, id: `canvas-${name}`, name: name === 'app' ? 'Client app' : name === 'admin' ? 'Administration' : 'Landing', pagePaths: [pagePath], order: ['landing', 'app', 'admin'].indexOf(name) };
    const states = name === 'app' ? ['desktop', 'mobile', 'empty', 'loading', 'error'] : ['desktop', 'mobile'];
    const paths = states.map((state) => `canvases/${name}/pages/main/artboards/${state}/artboard.json`);
    files[pagePath] = { schemaVersion: 1, id: `page-${name}`, canvasId: `canvas-${name}`, name: name === 'app' ? 'Inbox' : 'Overview', route: name === 'landing' ? '/' : `/${name}`, artboardPaths: paths, order: 0 };
    states.forEach((state, order) => { const scenario = ['empty', 'loading', 'error'].includes(state) ? state : 'default'; files[paths[order] ?? ''] = { schemaVersion: 1, id: `artboard-${name}-${state}`, pageId: `page-${name}`, name: `${name} ${state}`, order, position: { x: order * 1220, y: 0 }, viewport: { width: state === 'mobile' ? 390 : 1120, height: state === 'mobile' ? 844 : 800 }, theme: 'light', entrypoint: { kind: name === 'app' ? 'react' : 'html', path: name === 'app' ? 'src/client.tsx' : `src/${name}.html`, ...(name === 'app' ? { exportName: 'default' } : {}) }, scenario: { id: scenario, fixturePath: `fixtures/${scenario}.json` } }; });
  }
  for (const state of ['default', 'empty', 'loading', 'error']) files[`fixtures/${state}.json`] = { state, rows: state === 'default' ? [{ id: 'team-atlas', label: 'Atlas workspace' }, { id: 'team-forest', label: 'Forest workspace' }, { id: 'team-summit', label: 'Summit workspace' }] : [] };
  for (const [filename, value] of Object.entries(files)) await atomicProjectWrite(root, filename, jsonText(value));
  await writeDemoFonts(root);
  for (const [filename, content] of Object.entries(demoSources)) await atomicProjectWrite(root, filename, content);
  for (const rule of RULE_NAMES) await atomicProjectWrite(root, `design-system/rules/${rule}.md`, `# ${rule}\n\nStatus: draft\n\nUse semantic tokens and the shared component library. ${demoRuleGuidance[rule] ?? (rule === 'accessibility' ? 'Keep visible keyboard focus, meaningful labels and actual contrast checks. Source palette fidelity does not establish WCAG conformance.' : 'Review this rule before marking the system ready.')}\n`);
}
