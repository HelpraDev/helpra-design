import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import postcss from 'postcss';
import { createService } from '../../src/service/index.js';
import { PROJECT_BRIEF_MAX_BYTES, projectBriefOutputSchema } from '../../src/contracts/project-brief.js';
import { systemSchema } from '../../src/contracts/system.js';
import { mcpTextBytes } from '../../src/service/mcp-content.js';
import { compileDesignTokens } from '../../src/system/tokens.js';
import { hashBytes } from '../../src/project/paths.js';
import { readSnapshot, readSnapshotManifest } from '../../src/project/revisions.js';
import { SearchBudget } from '../../src/search/budget.js';

test('copies descriptions into local starters and only lets a trusted owner seed a chosen folder', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-local-creation-'));
  const service = await createService({ stateDir: path.join(root, 'state'), registryDir: root });
  const actor = { kind: 'human', trustedLocal: true } as const;
  const systemFolder = path.join(root, 'selected-system');
  try {
    await mkdir(systemFolder);
    const system = { name: 'Local system', description: 'Tokens for the product site.', rootPath: systemFolder, slug: 'local-system' };
    expect(await service.operations.execute('design_create_design_system', system, { kind: 'agent', trustedLocal: false }))
      .toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await service.operations.execute('design_create_design_system', system, actor)).toMatchObject({ ok: true });
    expect(await readFile(path.join(systemFolder, 'README.md'), 'utf8')).toContain(system.description);
    expect(await service.operations.execute('design_create_design_system', { ...system, slug: 'another-system' }, actor))
      .toMatchObject({ ok: false, error: { code: 'source_conflict' } });
    expect(await readFile(path.join(systemFolder, 'README.md'), 'utf8')).toContain(system.description);
    const project = { rootPath: path.join(root, 'selected-project'), name: 'Local project',
      description: 'Screens for the product site.', create: true, designSystemId: system.slug };
    expect(await service.operations.execute('design_open_project', project, actor))
      .toMatchObject({ ok: true, data: { manifest: { description: project.description } } });
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  { count: 16, prefix: 'tone' }, { count: 32, prefix: 'tone' }, { count: 64, prefix: 'tone' }, { count: 64, prefix: 'a'.repeat(114) },
])('keeps semantic tokens in the starter brief with $count themes', async ({ count, prefix }) => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-system-many-themes-'));
  const service = await createService({ stateDir: path.join(root, 'state'), registryDir: root });
  const actor = { kind: 'agent', trustedLocal: false } as const;
  const systemId = 'theme-fixture';
  const themes = Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index + 1}`, label: `Tone ${index + 1}`, colorScheme: index % 2 === 0 ? 'light' : 'dark',
  }));
  try {
    const created = await service.operations.execute('design_create_design_system', {
      name: 'Theme fixture', slug: systemId, preset: 'helpra-calm', themes,
    }, actor);
    if (!created.ok) throw new Error(JSON.stringify(created.error));
    const project = await service.operations.execute('design_create_project', {
      operationId: 'create-starter', name: 'Starter', designSystemId: systemId, template: 'starter',
    }, actor);
    if (!project.ok) throw new Error(JSON.stringify(project.error));
    const result = await service.operations.execute('design_get_project_brief', { view: 'legacy', workingCopyId: project.data.workingCopyId }, actor);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const brief = projectBriefOutputSchema.parse(result.data);
    const background = brief.designSystem.tokens?.surface?.at(0);
    expect(background?.cssName).toBe('--hd-semantic-color-background');
    expect(Object.keys(background?.valuesByTheme ?? {})).toEqual(themes.map(({ id }) => id));
    expect(background?.valuesByTheme[`${prefix}-1`]).toBeTruthy();
    expect(background?.valuesByTheme[`${prefix}-2`]).toBeTruthy();
    expect(background?.valuesByTheme[`${prefix}-1`]).not.toBe(background?.valuesByTheme[`${prefix}-2`]);
    expect(mcpTextBytes(brief)).toBeLessThanOrEqual(PROJECT_BRIEF_MAX_BYTES);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(PROJECT_BRIEF_MAX_BYTES);
    const systemRoot = path.join(root, 'systems', systemId);
    const css = await readFile(path.join(systemRoot, 'tokens.css'), 'utf8');
    for (const { id } of themes) expect(css.match(new RegExp(`--hd-foundation-color-${id}-bg:`, 'g'))).toHaveLength(1);
    if (count === 64 && prefix === 'tone') {
      const { workingCopyId } = project.data;
      const { rootPath: projectRoot } = await service.workspace.getProject(workingCopyId);
      const entrypoint = brief.sampleScreens.at(0)?.entrypoint.path;
      if (!entrypoint) throw new Error('Missing starter artboard entrypoint');
      await writeFile(path.join(projectRoot, entrypoint), '<button data-design-id="legacy-search">Search target</button>');
      const system = systemSchema.parse(JSON.parse(await readFile(path.join(systemRoot, 'system.json'), 'utf8')));
      const layers = await Promise.all(Object.values(system.tokens).map(async file =>
        [file, await readFile(path.join(systemRoot, file.replace(/^design-system\//, '')), 'utf8')] as const));
      const build = compileDesignTokens(system, Object.fromEntries(layers));
      const legacyCss = Object.values(build.byTheme).map(({ theme, css }) => css.replace(':root {', `[data-theme="${theme}"] {`)).join('\n');
      expect(Buffer.byteLength(legacyCss)).toBeGreaterThan(8_000_000);
      await writeFile(path.join(systemRoot, 'tokens.css'), legacyCss);
      const legacy = await service.operations.execute('design_get_project_brief', { view: 'legacy', workingCopyId: project.data.workingCopyId }, actor);
      if (!legacy.ok) throw new Error(JSON.stringify(legacy.error));
      if ('view' in legacy.data) throw new Error('Expected the legacy brief');
      expect(legacy.data.project.contentRevision).not.toBe(brief.project.contentRevision);
      expect(legacy.data.designSystem.tokens).toEqual(brief.designSystem.tokens);
      const revision = await service.workspace.revision(project.data.workingCopyId);
      expect(revision.contentRevision).toBe(legacy.data.project.contentRevision);
      expect(revision.files).toContainEqual({
        path: 'design-system/tokens.css', hash: hashBytes(legacyCss), size: Buffer.byteLength(legacyCss),
      });
      const readme = await service.operations.execute('design_get_ds_doc', { systemId, docPath: 'README.md' }, actor);
      if (!readme.ok) throw new Error(JSON.stringify(readme.error));
      const updated = await service.operations.execute('design_upsert_ds_doc', {
        systemId, docPath: 'README.md', markdown: '# Updated overview', expectedRevision: readme.data.contentRevision,
      }, actor);
      if (!updated.ok) throw new Error(JSON.stringify(updated.error));
      const { contentRevision } = await service.workspace.revision(workingCopyId);
      expect(contentRevision).not.toBe(revision.contentRevision);
      await expect(readSnapshotManifest(projectRoot, contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
      const query = { workingCopyId, selector: 'button[data-design-id="legacy-search"]' };
      const found = await service.operations.execute('design_find_elements', query, actor);
      if (!found.ok) throw new Error(JSON.stringify(found.error));
      expect(found.data).toMatchObject({ contentRevision, total: 1, matches: [{ textSnippet: 'Search target' }] });
      const snapshot = await readSnapshot(projectRoot, contentRevision, new SearchBudget());
      expect(snapshot.files).toContainEqual({
        path: 'design-system/tokens.css', hash: hashBytes(legacyCss), size: Buffer.byteLength(legacyCss),
      });
      expect(snapshot.files).toContainEqual(expect.objectContaining({
        path: 'design-system/README.md', hash: updated.data.doc.sha256,
      }));
      expect(await service.operations.execute('design_find_elements', { ...query, contentRevision }, actor)).toEqual(found);
      await writeFile(path.join(systemRoot, 'other.css'), legacyCss);
      expect(await service.operations.execute('design_get_project_brief', { view: 'legacy', workingCopyId: project.data.workingCopyId }, actor))
        .toMatchObject({ ok: false, error: { code: 'resource_limit' } });
    }
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('generated CSS keeps foundation aliases that resolve differently in light and dark', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-system-themed-foundation-'));
  const service = await createService({ stateDir: path.join(root, 'state'), registryDir: root });
  const actor = { kind: 'agent', trustedLocal: false } as const;
  const systemId = 'theme-aliases';
  try {
    const created = await service.operations.execute('design_create_design_system', {
      name: 'Theme aliases', slug: systemId, preset: 'minimal-dtcg',
    }, actor);
    if (!created.ok) throw new Error(JSON.stringify(created.error));
    const systemRoot = path.join(root, 'systems', systemId);
    const file = 'tokens/foundation.tokens.json';
    const foundation = JSON.parse(await readFile(path.join(systemRoot, file), 'utf8'));
    foundation.foundation.fallback = { $type: 'color', $value: '{semantic.color.background}' };
    foundation.foundation.shared = { $type: 'color', $value: '{foundation.color.light.background}' };
    const changed = await service.operations.execute('design_apply_design_system_files', {
      systemId, expectedRevision: created.data.contentRevision, changes: [{ path: file, content: JSON.stringify(foundation) }],
    }, actor);
    if (!changed.ok) throw new Error(JSON.stringify(changed.error));
    const css = postcss.parse(await readFile(path.join(systemRoot, 'tokens.css'), 'utf8'));
    const aliases = new Map<string, string>();
    css.walkDecls('--hd-foundation-fallback', decl => {
      if (decl.parent?.type === 'rule') aliases.set(decl.parent.selector, decl.value);
    });
    expect([...aliases]).toEqual([
      [':root:not([data-theme]), [data-theme="light"]', 'color(srgb 1 1 1 / 1)'],
      ['[data-theme="dark"]', 'color(srgb 0.09019607843137255 0.09803921568627451 0.11372549019607843 / 1)'],
    ]);
    const shared: string[] = [];
    css.walkDecls('--hd-foundation-shared', decl => { shared.push(decl.value); });
    expect(shared).toEqual(['color(srgb 1 1 1 / 1)']);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects a registered design system when a parent resolves to a different realpath', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-system-root-'));
  const service = await createService({ stateDir: path.join(root, 'state'), registryDir: root });
  const actor = { kind: 'agent', trustedLocal: false } as const;
  try {
    const systemId = 'canonical-fixture';
    const created = await service.operations.execute('design_create_design_system', { name: 'Canonical', slug: systemId }, actor);
    if (!created.ok) throw new Error(JSON.stringify(created.error));
    const registeredParent = path.join(root, 'systems');
    const movedParent = path.join(root, 'moved');
    const registeredRoot = (await service.workspace.resolveRegisteredDesignSystem(systemId)).rootPath;
    await rename(registeredParent, movedParent);
    await symlink(movedParent, registeredParent, 'junction');

    const entry = (await service.workspace.listDesignSystems()).find(system => system.systemId === systemId);
    expect(entry).toMatchObject({ rootPath: registeredRoot, available: false });
    await expect(service.workspace.resolveRegisteredDesignSystem(systemId)).rejects.toMatchObject({ code: 'symlink_escape' });
    expect(await service.operations.execute('design_get_ds_doc', { systemId, docPath: 'README.md' }, actor))
      .toMatchObject({ ok: false, error: { code: 'symlink_escape' } });
    expect(await service.operations.execute('design_upsert_ds_doc', {
      systemId, docPath: 'README.md', markdown: '# Changed', expectedRevision: created.data.contentRevision,
    }, actor)).toMatchObject({ ok: false, error: { code: 'symlink_escape' } });
    expect(await readFile(path.join(movedParent, systemId, 'README.md'), 'utf8')).toMatch(/^# Canonical\n/);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('agent creates a portable custom design system and writes its overview with CAS', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'managed-design-system-'));
  const service = await createService({ stateDir: path.join(root, 'state'), registryDir: root });
  const actor = { kind: 'agent', trustedLocal: false } as const;
  try {
    const created = await service.operations.execute('design_create_design_system', {
      name: 'North UI', slug: 'north-ui', preset: 'minimal-dtcg',
      themes: [{ id: 'paper', label: 'Paper', colorScheme: 'light' },
        { id: 'oled', label: 'OLED', colorScheme: 'dark' },
        { id: 'high-contrast', label: 'High contrast', colorScheme: 'dark' }],
      importSpecifier: '@north/ui',
    }, actor);
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error.message);
    expect(created.data).not.toHaveProperty('rootPath');
    const css = await readFile(path.join(root, 'systems/north-ui/tokens.css'), 'utf8');
    expect(css).toContain('[data-theme="high-contrast"]');
    const doc = await service.operations.execute('design_upsert_ds_doc', {
      systemId: 'north-ui', expectedRevision: created.data.contentRevision, expectedSha256: null,
      docPath: 'rules/contrast.md', markdown: '# Contrast\n\n## Examples\n\nUse the shared palette.',
    }, actor);
    if (!doc.ok) throw new Error(JSON.stringify(doc.error));
    const read = await service.operations.execute('design_get_ds_doc', {
      systemId: 'north-ui', docPath: 'rules/contrast.md',
    }, actor);
    expect(read).toMatchObject({ ok: true, data: { title: 'Contrast', headings: [{ title: 'Contrast' }, { title: 'Examples' }] } });
    const rejected = await service.operations.execute('design_delete_ds_doc', {
      systemId: 'north-ui', docPath: '../registry.json', expectedRevision: doc.data.contentRevision,
    }, actor);
    expect(rejected.ok).toBe(false);
    const stale = await service.operations.execute('design_delete_ds_doc', {
      systemId: 'north-ui', docPath: 'rules/contrast.md', expectedRevision: created.data.contentRevision,
    }, actor);
    expect(stale).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('document CAS, order, hunks, path and link confinement, and protected README', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-system-documents-'));
  const service = await createService({ stateDir: path.join(root, 'state'), registryDir: root });
  const agent = { kind: 'agent', trustedLocal: false } as const;
  const systemId = 'test-docs';
  try {
    const result = await service.operations.execute('design_create_design_system', { name: 'Test', slug: systemId }, agent);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const first = await service.operations.execute('design_upsert_ds_doc', {
      systemId, docPath: 'docs/guide.md', markdown: '# A guide\n\nFirst paragraph.', order: 1, expectedRevision: result.data.contentRevision,
    }, agent);
    if (!first.ok) throw new Error(JSON.stringify(first.error));
    const second = await service.operations.execute('design_upsert_ds_doc', {
      systemId, docPath: 'docs/guide.md', expectedRevision: first.data.contentRevision, expectedSha256: first.data.doc.sha256,
      hunks: [{ oldText: 'First', newText: 'Second' }],
    }, agent);
    if (!second.ok) throw new Error(JSON.stringify(second.error));
    expect(second.data.doc.markdown).toContain('Second paragraph.');
    const list = await service.operations.execute('design_list_ds_docs', { systemId }, agent);
    expect(list).toMatchObject({ ok: true, data: { docs: expect.arrayContaining([
      expect.objectContaining({ order: 0, docPath: 'README.md', isDefaultOverview: true }),
      expect.objectContaining({ order: 1, docPath: 'docs/guide.md', title: 'A guide' }),
    ]) } });
    for (const docPath of ['rules/../README.md', '%2e%2e/secret.md', 'rules\\abc.md', '/etc/secret.md', 'components/one/README.md']) {
      expect(await service.operations.execute('design_get_ds_doc', { systemId, docPath }, agent)).toMatchObject({ ok: false });
    }
    const guard = await service.operations.execute('design_delete_ds_doc', {
      systemId, docPath: 'README.md', expectedRevision: second.data.contentRevision,
    }, agent);
    expect(guard).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    const stale = await service.operations.execute('design_delete_ds_doc', {
      systemId, docPath: 'docs/guide.md', expectedRevision: second.data.contentRevision, expectedSha256: first.data.doc.sha256,
    }, agent);
    expect(stale).toMatchObject({ ok: false, error: { code: 'file_conflict' } });
    const deleted = await service.operations.execute('design_delete_ds_doc', {
      systemId, docPath: 'docs/guide.md', expectedRevision: second.data.contentRevision, expectedSha256: second.data.doc.sha256,
    }, agent);
    expect(deleted).toMatchObject({ ok: true });
    expect(await service.operations.execute('design_get_ds_doc', { systemId, docPath: 'docs/guide.md' }, agent))
      .toMatchObject({ ok: false, error: { code: 'missing_reference' } });
    const { symlink } = await import('node:fs/promises');
    await symlink(path.join(root, 'systems', systemId, 'README.md'), path.join(root, 'systems', systemId, 'linked.md'));
    expect(await service.operations.execute('design_get_ds_doc', { systemId, docPath: 'linked.md' }, agent)).toMatchObject({ ok: false });
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('manages custom theme layers, typed tokens, components, batch CAS and archive through MCP', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-system-mcp-'));
  const service = await createService({ stateDir: path.join(root, 'state'), registryDir: root });
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { createMcpServer } = await import('../../src/service/mcp.js');
  const agent = { kind: 'agent', trustedLocal: false } as const;
  const systemId = 'starter-ui';
  const { createServiceClient } = await import('../../src/service/client.js');
  const mcp = createMcpServer({
    ...createServiceClient({ origin: service.controlOrigin, token: service.agentToken, expectedActor: 'agent' }),
    guide: async () => { throw new Error('Guide is outside this scenario'); },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'design-system-fixture', version: '1' });
  try {
    await mcp.connect(serverTransport);
    await client.connect(clientTransport);
    const tools = (await client.listTools()).tools.map(tool => tool.name);
    expect(tools).toContain('design_create_design_system');
    expect(tools).toContain('design_upsert_ds_doc');
    expect(tools).toContain('design_set_design_system_tokens');
    expect(tools).not.toContain('design_purge_design_system');
    expect(tools).not.toContain('design_register_design_system');
    const created = await client.callTool({ name: 'design_create_design_system',
      arguments: { name: 'Starter UI', slug: systemId, preset: 'minimal-dtcg' } });
    expect(created).toMatchObject({ isError: false, structuredContent: { ok: true, data: { systemId, contentRevision: expect.stringMatching(/^sha256:/) } } });
    expect(JSON.stringify(created)).not.toContain(root);
    const result = await service.operations.execute('design_list_ds_docs', { systemId }, agent);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const edit = async (name: string, args: Record<string, unknown>, expectedRevision: string) => {
      const response = await client.callTool({ name, arguments: { systemId, expectedRevision, ...args } });
      if (response.isError) throw new Error(JSON.stringify(response.content));
      const envelope = response.structuredContent;
      const output = typeof envelope === 'object' && envelope !== null && 'data' in envelope ? envelope.data : undefined;
      const revision = output && typeof output === 'object' && 'contentRevision' in output ? output.contentRevision : undefined;
      if (typeof revision !== 'string') throw new Error('Missing design-system revision from MCP');
      return revision;
    };
    let revision = await edit('design_manage_design_system_themes', {
      action: 'add', theme: { id: 'high-contrast', label: 'High contrast', colorScheme: 'dark' },
      fromThemeId: 'dark', patches: [{ name: 'background', value: '#000000' }],
    }, result.data.contentRevision);
    revision = await edit('design_manage_design_system_themes', {
      action: 'set_default', themeId: 'high-contrast',
    }, revision);
    const linked = await service.operations.execute('design_create_project', {
      operationId: 'linked-project', slug: 'linked-project', name: 'Linked project', designSystemId: systemId, template: 'starter',
    }, agent);
    if (!linked.ok) throw new Error(JSON.stringify(linked.error));
    const blocked = await service.operations.execute('design_manage_design_system_themes', {
      systemId, expectedRevision: revision, action: 'remove', themeId: 'high-contrast',
    }, agent);
    expect(blocked).toMatchObject({ ok: false, error: { code: 'source_conflict', details: { usages: [{ workingCopyId: linked.data.workingCopyId }] } } });
    await service.workspace.removeProject(linked.data.workingCopyId);
    revision = await edit('design_set_design_system_tokens', { patches: [
      { kind: 'shadow', name: 'shadow-control', value: [{ x: 0, y: 1, blur: 2, spread: 0, color: '#00000055' }] },
      { kind: 'semanticRole', theme: 'high-contrast', role: 'semantic.color.text', value: '#FFFFFF' },
      { kind: 'fontFamily', name: 'font-caption', value: 'Inter, sans-serif' },
      { kind: 'spacing', name: 'space-card', value: 20 },
      { kind: 'radius', name: 'dialog', value: 16 },
      { kind: 'renameToken', path: 'foundation.spacing.space-card', newName: 'section' },
    ] }, revision);
    const systemRoot = path.join(root, 'systems', systemId);
    const css = await readFile(path.join(systemRoot, 'tokens.css'), 'utf8');
    expect(css).toContain(':root:not([data-theme]), [data-theme="high-contrast"]');
    expect(css).toContain('--hd-foundation-shadow-control: 0px 1px 2px 0px color(');
    expect(css).toContain('--hd-foundation-font-caption: "Inter", sans-serif');
    expect(css).toContain('--hd-foundation-spacing-section: 20px');
    const source = { id: 'btn', name: 'Button', slug: 'button', kind: 'react', exportName: 'Button',
      variants: { base: {} }, code: 'export const Button = () => <button>Open</button>;',
      css: 'button { border-radius: var(--hd-foundation-radius-dialog); }' };
    const unsafe = await client.callTool({ name: 'design_upsert_design_system_component', arguments: {
      systemId, expectedRevision: revision, component: { ...source, code: 'import fs from "node:fs"; export const Button = () => <button />;' },
    } });
    expect(unsafe.isError).toBe(true);
    revision = await edit('design_upsert_design_system_component', { component: source }, revision);
    const screenshot = await client.callTool({ name: 'design_screenshot_design_system',
      arguments: { systemId, componentId: 'btn', themeId: 'high-contrast' } });
    if (screenshot.isError) throw new Error(JSON.stringify(screenshot.content));
    expect(screenshot.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'image', mimeType: 'image/png' }),
      expect.objectContaining({ type: 'resource_link', mimeType: 'image/png' }),
    ]));
    const conflict = await client.callTool({ name: 'design_apply_design_system_files', arguments: {
      systemId, expectedRevision: revision, changes: [
        { path: 'docs/atomic.md', content: '# Atomic' },
        { path: 'tokens.css', content: '@import "https://example.invalid/misuse";' },
      ],
    } });
    expect(conflict.isError).toBe(true);
    const absent = await service.operations.execute('design_get_ds_doc', { systemId, docPath: 'docs/atomic.md' }, agent);
    expect(absent.ok).toBe(false);
    const validated = await service.operations.execute('design_validate_design_system', { systemId }, agent);
    expect(validated).toMatchObject({ ok: true, data: { passed: true } });
    revision = await edit('design_delete_design_system_component', { componentId: 'btn' }, revision);
    revision = await edit('design_manage_design_system_themes', { action: 'remove', themeId: 'high-contrast' }, revision);
    const archive = await service.operations.execute('design_archive_design_system', { systemId, expectedRevision: revision }, agent);
    if (!archive.ok) throw new Error(JSON.stringify(archive.error));
    expect(await readFile(path.join(root, 'state/trash/systems', archive.data.archiveId, 'README.md'), 'utf8')).toContain('# Starter UI');
    const purge = { systemId, archiveId: archive.data.archiveId };
    expect(await service.operations.execute('design_purge_design_system', purge, agent)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await service.operations.execute('design_purge_design_system', purge, { kind: 'human', trustedLocal: true })).toMatchObject({ ok: true });
  } finally {
    await client.close();
    await mcp.close();
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

test('generated artboards, brief token values and native exports use a custom third theme and package name', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-system-brief-'));
  const service = await createService({ stateDir: path.join(root, 'state'), registryDir: root });
  const { createDemoProject } = await import('../../src/project/index.js');
  const { writeFile } = await import('node:fs/promises');
  const { systemSchema } = await import('../../src/contracts/system.js');
  const { projectBriefOutputSchema } = await import('../../src/contracts/project-brief.js');
  const actor = { kind: 'agent', trustedLocal: false } as const;
  try {
    const projectRoot = path.join(root, 'demo');
    await createDemoProject(projectRoot);
    const file = (name: string) => path.join(projectRoot, name);
    const descriptor = file('design-system/system.json');
    const system = systemSchema.parse(JSON.parse(await readFile(descriptor, 'utf8')));
    const dark = system.tokens.dark;
    if (!dark) throw new Error('Expected dark token source');
    const extraLayer = 'design-system/tokens/semantic.ink-oled.tokens.json';
    await writeFile(file(extraLayer), await readFile(file(dark)));
    await writeFile(descriptor, JSON.stringify({ ...system, importSpecifier: '@north/ui-kit',
      tokens: { ...system.tokens, 'ink-oled': extraLayer } }));
    const artboard = file('canvases/app/pages/main/artboards/desktop/artboard.json');
    await writeFile(artboard, JSON.stringify({ ...JSON.parse(await readFile(artboard, 'utf8')), theme: 'ink-oled' }));
    await writeFile(file('components/index.ts'), 'export { Button as Action } from "./react-button/Button";');
    await writeFile(file('src/client.tsx'), 'import { Action } from "@north/ui-kit"; export default () => <main><Action /><Action /></main>;');
    await writeFile(file('design-system/tokens.css'), ':root { --panel: white } :root[data-theme="ink-oled"] { --panel: black }');
    const context = await service.workspace.openProject({ rootPath: projectRoot });
    const result = await service.operations.execute('design_get_project_brief', { view: 'legacy', workingCopyId: context.workingCopyId, maxSamples: 9 }, actor);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const brief = projectBriefOutputSchema.parse(result.data);
    expect(brief.project.themes).toContain('ink-oled');
    expect(brief.sampleScreens).toEqual(expect.arrayContaining([expect.objectContaining({ theme: 'ink-oled' })]));
    expect(brief.designSystem.tokens?.surface).toContainEqual({ cssName: '--panel', valuesByTheme: { light: 'white', dark: 'white', 'ink-oled': 'black' } });
    expect(brief.designSystem.components).toEqual(expect.arrayContaining([
      expect.objectContaining({ exportName: 'Action', importSpecifier: '@north/ui-kit', usageCount: 10 }),
    ]));
    const render = await service.operations.execute('design_render', {
      workingCopyId: context.workingCopyId, artboardId: 'artboard-app-desktop',
    }, actor);
    if (!render.ok || render.data.status !== 'ready') throw new Error(JSON.stringify(render));
    expect(render.data.theme).toBe('ink-oled');
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('reads the previous system revision after an interrupted multi-file edit', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-system-journal-'));
  const stateDir = path.join(root, 'state');
  const service = await createService({ stateDir, registryDir: root });
  const { designSystemJournal } = await import('../../src/project/design-system-journal.js');
  const { managedDirectory } = await import('../../src/project/design-system-transaction.js');
  const { hashBytes } = await import('../../src/project/paths.js');
  const actor = { kind: 'agent', trustedLocal: false } as const;
  try {
    const systemId = 'journal-fixture';
    const result = await service.operations.execute('design_create_design_system', { name: 'Journal', slug: systemId }, actor);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const systemRoot = path.join(root, 'systems', systemId);
    const newReadme = '# Partial write';
    const readme = path.join(systemRoot, 'README.md');
    const before = await readFile(readme);
    await designSystemJournal(await managedDirectory(stateDir, 'ds-journals'), systemRoot).start([
      { path: 'README.md', before: before.toString('base64'), afterHash: hashBytes(newReadme) },
      { path: 'new.md', before: null, afterHash: hashBytes('# Unwritten document') },
    ]);
    await writeFile(readme, newReadme);
    const read = await service.operations.execute('design_get_ds_doc', { systemId, docPath: 'README.md' }, actor);
    expect(read).toMatchObject({ ok: true, data: { title: 'Journal', contentRevision: result.data.contentRevision } });
    expect(await readFile(readme)).toEqual(before);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('batch edits cannot write to a registered system outside managed storage', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-system-external-'));
  const service = await createService({ stateDir: path.join(root, 'state'), registryDir: root });
  const actor = { kind: 'agent', trustedLocal: false } as const;
  try {
    const created = await service.operations.execute('design_create_design_system', { name: 'Managed', slug: 'managed' }, actor);
    if (!created.ok) throw new Error(JSON.stringify(created.error));
    const external = path.join(root, 'external');
    await cp(path.join(root, 'systems', 'managed'), external, { recursive: true });
    const descriptor = path.join(external, 'system.json');
    const contents = (await readFile(descriptor, 'utf8')).replace('"id": "managed"', '"id": "external"');
    await writeFile(descriptor, contents);
    await service.workspace.registerDesignSystem({ rootPath: external });
    const original = await service.operations.execute('design_get_ds_doc', { systemId: 'external', docPath: 'README.md' }, actor);
    if (!original.ok) throw new Error(JSON.stringify(original.error));
    expect(await service.operations.execute('design_apply_design_system_files', {
      systemId: 'external', expectedRevision: original.data.contentRevision,
      changes: [{ path: 'README.md', content: '# Changed' }],
    }, actor)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await readFile(path.join(external, 'README.md'), 'utf8')).toBe(original.data.markdown);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});
