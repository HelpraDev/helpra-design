import { mkdir, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, test, vi } from 'vitest';
import { z } from 'zod';
import { designSystemSkillFieldsSchema, MAX_DOCUMENT_BYTES, SNAPSHOT_SKILL_PATH, systemSkillReadSchema } from '../../src/contracts/design-system-skill.js';
import { dsOverviewSchema } from '../../src/contracts/design-system-lifecycle.js';
import { DesignError, revisionSchema } from '../../src/contracts/common.js';
import { PROJECT_BRIEF_MAX_BYTES } from '../../src/contracts/project-brief.js';
import * as authoringSystem from '../../src/brief/authoring-system.js';
import { hashBytes } from '../../src/project/paths.js';
import * as paths from '../../src/project/paths.js';
import { historyPrefix, readSnapshotManifest } from '../../src/project/revisions.js';
import { manifestSchema } from '../../src/contracts/project.js';
import { componentSchema, systemSchema } from '../../src/contracts/system.js';
import { createDemoProject } from '../../src/project/index.js';
import { createService } from '../../src/service/index.js';
import { createDesignService } from '../../src/system/index.js';
import { createMcpServer } from '../../src/service/mcp.js';
import { seedTokenEditingSystem } from './design-system-token-fixture.js';
import { textResultSchema } from './mcp-ergonomics.fixture.js';

const systemId = 'system-helpra';
const actor = { kind: 'agent', trustedLocal: false, channel: 'mcp' } as const;
const markdown = '# Design rules\n\nUse [semantic tokens](#colors).\n';

vi.mock('node:fs/promises', { spy: true });

test('reads the root skill through the overview and omits missing files and rejects symlinks', async () => {
  const { dir, dsRoot, stateDir } = await seedTokenEditingSystem();
  const service = await createService({ stateDir, controlPort: 0, previewPort: 0, loopbackAutoAuth: true });
  try {
    await service.workspace.registerDesignSystem({ rootPath: dsRoot });
    const read = async () => {
      const response = await fetch(`${service.controlOrigin}/api/design-systems/${systemId}/docs`);
      expect(response.status).toBe(200);
      return z.object({ ok: z.literal(true), data: z.object({ docs: z.array(z.object({ docPath: z.string(), markdown: z.string() })) }) })
        .parse(await response.json()).data.docs;
    };
    const skill = path.join(dsRoot, 'SKILL.md');
    expect((await read()).some(doc => doc.docPath === 'SKILL.md')).toBe(false);
    await writeFile(skill, markdown);
    expect(await read()).toContainEqual({ docPath: 'SKILL.md', markdown });
    await rm(skill);
    const outside = path.join(dir, 'outside.md');
    await writeFile(outside, '# Outside the design system');
    await symlink(outside, skill);
    const rejected = await fetch(`${service.controlOrigin}/api/design-systems/${systemId}/docs`);
    expect(rejected.status).toBe(403);
    expect(await rejected.text()).not.toContain('# Outside the design system');
    const invalidPath = await service.operations.execute('design_get_ds_doc', { systemId, docPath: '../outside.md' }, actor);
    expect(invalidPath).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('local document titles come from Markdown after commented nested frontmatter', async () => {
  const { dir, dsRoot, stateDir } = await seedTokenEditingSystem();
  const service = await createService({ stateDir, controlPort: 0, previewPort: 0, loopbackAutoAuth: true });
  try {
    await service.workspace.registerDesignSystem({ rootPath: dsRoot });
    const skill = '---\n# Maintainer notes\nmetadata:\n  author: Team\n---\n\n# Actual title\n\nBody text';
    const overview = '---\n# Section heading\n\nBody text\n---';
    await writeFile(path.join(dsRoot, 'SKILL.md'), skill);
    await writeFile(path.join(dsRoot, 'README.md'), overview);
    const response = await fetch(`${service.controlOrigin}/api/design-systems/${systemId}/docs`);
    expect(response.status).toBe(200);
    const { data } = z.object({ ok: z.literal(true), data: dsOverviewSchema }).parse(await response.json());
    expect(data.docs).toEqual(expect.arrayContaining([
      expect.objectContaining({ docPath: 'SKILL.md', markdown: skill, title: 'Actual title',
        headings: [{ title: 'Actual title', line: 7, level: 1 }] }),
      expect.objectContaining({ docPath: 'README.md', markdown: overview, title: 'Section heading',
        headings: [{ title: 'Section heading', line: 2, level: 1 }] }),
    ]));
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

async function withProjectSkill(run: (fixture: {
  workingCopyId: string;
  projectRoot: string;
  stateDir: string;
  dsRoot: string;
  workspace: Awaited<ReturnType<typeof createService>>['workspace'];
  writeSkill: (content: string) => Promise<void>;
  call: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  list: () => ReturnType<Client['listTools']>;
  assertUnsaved: () => Promise<string>;
  save: () => Promise<{ contentRevision: string; savedSkill: string }>;
  fail: (name: string, args: Record<string, unknown>) => Promise<string>;
}) => Promise<void>) {
  const { dir, dsRoot, stateDir } = await seedTokenEditingSystem();
  const projectRoot = path.join(dir, 'project');
  const service = await createService({ stateDir, controlPort: 0, previewPort: 0, loopbackAutoAuth: true });
  const server = createMcpServer({
    guide: () => createDesignService(service.workspace).getGuide(),
    listOperations: async () => service.operations.listOperations(actor),
    execute: (name, input) => service.operations.execute(name, input, actor),
    resource: async () => { throw new Error('This test requests no reference images.'); },
  });
  const client = new Client({ name: 'skill-regression', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(right);
    await client.connect(left);
    await createDemoProject(projectRoot);
    const manifest = manifestSchema.parse(JSON.parse(await readFile(path.join(projectRoot, 'design.manifest.json'), 'utf8')));
    await writeFile(path.join(projectRoot, 'design.manifest.json'), JSON.stringify({
      ...manifest, designSystemRef: { systemId },
      componentDirs: [{ kind: 'shared_package', sourceId: 'helpra-ui' }],
    }));
    await writeFile(path.join(dsRoot, 'README.md'), '# Design system overview');
    await service.workspace.registerDesignSystem({ rootPath: dsRoot });
    const { workingCopyId } = await service.workspace.openProject({ rootPath: projectRoot });
    const request = async (name: string, args: Record<string, unknown>) =>
      textResultSchema.parse(await client.callTool({ name, arguments: { workingCopyId, ...args } }));
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const response = await request(name, args);
      const json = response.content[0]?.text;
      expect(response.isError, json?.slice(0, 800)).toBe(false);
      if (args.view === 'legacy') expect(Buffer.byteLength(JSON.stringify(response.content[0]))).toBeLessThanOrEqual(PROJECT_BRIEF_MAX_BYTES);
      if (args.detail === 'skill' || args.read === 'chunk') {
        expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(16 * 1024);
        expect(response.content).toHaveLength(1);
      }
      return z.object({ ok: z.literal(true), data: z.record(z.string(), z.unknown()) }).parse(JSON.parse(json ?? '')).data;
    };
    const revision = async () => (await service.workspace.revision(workingCopyId)).contentRevision;
    await run({ workingCopyId, projectRoot, dsRoot, stateDir, workspace: service.workspace,
      writeSkill: content => writeFile(path.join(dsRoot, 'SKILL.md'), content), call,
      list: () => client.listTools(),
      async assertUnsaved() {
        const contentRevision = await revision();
        await expect(readSnapshotManifest(projectRoot, contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
        return contentRevision;
      },
      async save() {
        const contentRevision = await revision();
        await service.workspace.ensureSnapshot(workingCopyId, contentRevision);
        return { contentRevision, savedSkill: path.join(projectRoot, historyPrefix(contentRevision), 'files', SNAPSHOT_SKILL_PATH) };
      },
      async fail(name, args) {
        const response = await request(name, args);
        expect(response.isError).toBe(true);
        const result = z.object({ ok: z.literal(false), error: z.object({ code: z.string() }) })
          .parse(JSON.parse(response.content[0]?.text ?? ''));
        return result.error.code;
      } });
  } finally {
    await client.close();
    await server.close();
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const sourcePage = z.object({ nextCursor: z.string().optional(), chunk: z.object({
  path: z.string(), hash: z.string(), size: z.number(), content: z.string(), encoding: z.enum(['utf8', 'base64']),
  offset: z.number(), nextOffset: z.number(), complete: z.boolean(),
}) });

async function readAllPages(call: (args: Record<string, unknown>) => Promise<Record<string, unknown>>) {
  const pages: Buffer[] = [];
  let cursor: string | undefined, offset = 0;
  do {
    const parsed = sourcePage.parse(await call(cursor ? { cursor } : {}));
    const { chunk } = parsed;
    expect(chunk.offset).toBe(offset);
    expect(chunk.nextOffset).toBeGreaterThan(offset);
    const bytes = Buffer.from(chunk.content, chunk.encoding);
    expect(bytes.length).toBe(chunk.nextOffset - offset);
    pages.push(bytes);
    offset = chunk.nextOffset;
    cursor = parsed.nextCursor;
    expect(chunk.complete).toBe(!cursor);
  } while (cursor);
  return Buffer.concat(pages);
}

test('MCP advertises and returns the active skill in every brief view with a pinned components hint', async () => {
  await withProjectSkill(async ({ workingCopyId, call, list, writeSkill }) => {
    const descriptions = new Map((await list()).tools.map(tool => [tool.name, tool.description]));
    for (const name of ['design_get_design_system', 'design_get_system', 'design_get_project_brief']) {
      expect(descriptions.get(name)).toContain('skillMarkdown');
    }
    expect(descriptions.get('design_get_project_brief')).toContain('skillRead');
    expect(await call('design_get_design_system')).not.toHaveProperty('skillMarkdown');
    expect(await call('design_get_project_brief', { maxReferenceImages: 0 })).not.toHaveProperty('designSystem.skillMarkdown');
    // The skill has its own allowance above the compact metadata budget.
    const source = markdown + 'Use the active system.\n'.repeat(1100);
    await writeSkill(source);
    const components = await call('design_get_project_brief', { view: 'components' });
    const pinned = systemSkillReadSchema.parse(components.skillRead);
    expect(components).toMatchObject({ view: 'components', project: { workingCopyId, contentRevision: pinned.arguments.contentRevision } });
    expect(components).not.toHaveProperty('designSystem');
    expect(pinned.arguments.workingCopyId).toBe(workingCopyId);
    const readPinned = () => readAllPages(page => call(pinned.tool, { ...pinned.arguments, ...page }));
    expect((await readPinned()).toString()).toBe(source);
    expect(await call('design_get_system')).toHaveProperty('skillMarkdown', source);
    for (const view of [undefined, 'authoring'] as const) {
      const brief = await call('design_get_project_brief', { view, maxReferenceImages: 0 });
      expect(brief).toMatchObject({ view: 'authoring', designSystem: { skillMarkdown: source,
        documents: expect.arrayContaining([{ path: SNAPSHOT_SKILL_PATH, content: source }]) } });
    }
    await writeSkill(markdown);
    expect(await call('design_get_project_brief', { view: 'legacy' })).toMatchObject({
      designSystem: { skillMarkdown: markdown, documents: expect.arrayContaining([{ title: 'Design rules', path: SNAPSHOT_SKILL_PATH }]) },
    });
    expect(await call('design_get_project_brief', { view: 'legacy', contentRevision: pinned.arguments.contentRevision }))
      .toHaveProperty('designSystem.skillMarkdown', source);
    expect((await readPinned()).toString()).toBe(source);
  });
});

test.each(['components', 'work-limit fallback'] as const)('%s pins the skill before a first follow-up following an edit', async mode => {
  await withProjectSkill(async ({ assertUnsaved, call, writeSkill }) => {
    await writeSkill(markdown);
    const contentRevision = await assertUnsaved();
    const stub = mode === 'work-limit fallback' ? vi.spyOn(authoringSystem, 'readBriefTokens')
      .mockRejectedValueOnce(new DesignError('resource_limit', 'Simulated authoring work budget exhaustion')) : undefined;
    try {
      const brief = await call('design_get_project_brief', {
        view: mode === 'components' ? 'components' : 'authoring', maxReferenceImages: 0,
      });
      const read = systemSkillReadSchema.parse(brief.skillRead);
      expect(brief).toMatchObject({ view: 'components', project: { contentRevision } });
      expect(read.arguments.contentRevision).toBe(contentRevision);
      if (stub) expect(brief.warnings).toEqual([expect.stringContaining('work limit')]);

      await writeSkill('# New instructions');
      expect(await call(read.tool, read.arguments)).toMatchObject({ view: 'skill', chunk: { content: markdown, complete: true } });
    } finally { stub?.mockRestore(); }
  });
});

test('components and legacy continuations fit with 36 additional descriptors and a 70 KiB skill', async () => {
  await withProjectSkill(async ({ assertUnsaved, call, fail, projectRoot, writeSkill }) => {
    const component = componentSchema.parse(JSON.parse(await readFile(path.join(projectRoot, 'components/button/component.json'), 'utf8')));
    for (let index = 0; index < 36; index++) {
      const id = `padded-component-${index}`, dir = path.join(projectRoot, 'components', id);
      await mkdir(dir);
      await writeFile(path.join(dir, 'component.json'), JSON.stringify({ ...component, id, mappingStatus: 'mock', examples: [],
        variants: { default: { description: 'A valid detailed component descriptor. '.repeat(12) } } }));
    }
    const source = markdown.padEnd(70 * 1024, 'x');
    await writeSkill(source);
    const contentRevision = await assertUnsaved();
    const legacy = await call('design_get_project_brief', { view: 'legacy' });
    const components = await call('design_get_project_brief', { view: 'components' });
    const fields = designSystemSkillFieldsSchema.parse(legacy.designSystem);
    expect(fields.skillMarkdown).toBeUndefined();
    expect(fields.skillDiagnostic).toMatchObject({
      code: 'skill_legacy_response_limit', actualBytes: Buffer.byteLength(source), limitBytes: PROJECT_BRIEF_MAX_BYTES,
    });
    const reads = [fields.skillDiagnostic?.read, components.skillRead].map(read => systemSkillReadSchema.parse(read));
    expect(legacy.project).toMatchObject({ contentRevision });
    await writeSkill('# New instructions');
    expect(await fail('design_get_design_system', { contentRevision })).toBe('resource_limit');
    for (const read of reads) {
      expect(read.arguments.contentRevision).toBe(contentRevision);
      expect((await readAllPages(page => call(read.tool, { ...read.arguments, ...page }))).toString()).toBe(source);
    }
  });
});

test.each([MAX_DOCUMENT_BYTES, MAX_DOCUMENT_BYTES + 1])('keeps other MCP system data for a %i-byte skill', async size => {
  await withProjectSkill(async ({ call, writeSkill }) => {
    const source = 'é'.repeat(Math.floor(size / 2)) + (size % 2 ? 'x' : '');
    await writeSkill(source);
    const metadata = await call('design_get_design_system');
    const alias = await call('design_get_system');
    const authoring = await call('design_get_project_brief', { view: 'authoring', maxReferenceImages: 0 });
    const legacy = await call('design_get_project_brief', { view: 'legacy' });
    expect(metadata).toHaveProperty('system.id', systemId);
    expect(authoring).toMatchObject({ designSystem: { id: systemId, documents: expect.arrayContaining([
      expect.objectContaining({ path: 'design-system/README.md' }),
    ]) } });
    expect(legacy).toHaveProperty('designSystem.documents');
    if (size === MAX_DOCUMENT_BYTES) {
      expect(metadata.skillMarkdown).toBe(source);
      expect(alias.skillMarkdown).toBe(source);
      expect(authoring).toMatchObject({ designSystem: { skillMarkdown: source,
        documents: expect.arrayContaining([{ path: SNAPSHOT_SKILL_PATH, content: source }]) } });
      expect(legacy).not.toHaveProperty('designSystem.skillMarkdown');
      expect(legacy).toHaveProperty('designSystem.skillDiagnostic', expect.objectContaining({
        code: 'skill_legacy_response_limit', actualBytes: size, limitBytes: PROJECT_BRIEF_MAX_BYTES,
      }));
    } else {
      const diagnostic = expect.objectContaining({ code: 'skill_size_limit', actualBytes: size, limitBytes: MAX_DOCUMENT_BYTES });
      for (const data of [metadata, alias, authoring.designSystem, legacy.designSystem]) {
        expect(data).not.toHaveProperty('skillMarkdown');
        expect(data).toHaveProperty('skillDiagnostic', diagnostic);
      }
      expect(authoring).not.toMatchObject({ designSystem: { documents: expect.arrayContaining([expect.objectContaining({ path: SNAPSHOT_SKILL_PATH })]) } });
      const fields = designSystemSkillFieldsSchema.parse(metadata);
      expect(fields.skillDiagnostic?.read?.tool).toBe('design_get_design_system');
      if (!fields.skillDiagnostic?.read) throw new Error('Expected saved source guidance');
      const read = fields.skillDiagnostic.read;
      expect(read.arguments.contentRevision).toBe(metadata.contentRevision);
      const chunk = await call(read.tool, read.arguments);
      expect(chunk).toMatchObject({ contentRevision: metadata.contentRevision, chunk: { path: SNAPSHOT_SKILL_PATH, size } });
      expect(chunk).toHaveProperty('nextCursor');
    }
  });
});


test.each([
  ['authoring', MAX_DOCUMENT_BYTES + 1],
  ['legacy', MAX_DOCUMENT_BYTES + 1],
  ['authoring', 4 * 1024 * 1024 + 1],
  ['legacy', 4 * 1024 * 1024 + 1],
  ['metadata', 4 * 1024 * 1024 + 1],
] as const)('cold %s read of a %i-byte skill gives a durable exact-revision continuation', async (view, size) => {
  await withProjectSkill(async ({ assertUnsaved, call, writeSkill }) => {
    const source = markdown.padEnd(size, 'x');
    await writeSkill(source);
    const contentRevision = await assertUnsaved();
    const result = view === 'metadata' ? await call('design_get_design_system') :
      await call('design_get_project_brief', { view, maxReferenceImages: 0 });
    if (view === 'metadata') expect(result).toHaveProperty('system.id', systemId);
    else if (view === 'authoring') expect(result).toHaveProperty('designSystem.id', systemId);
    else expect(result).toHaveProperty('designSystem.documents', expect.arrayContaining([
      expect.objectContaining({ path: 'design-system/README.md' }),
    ]));
    const fields = designSystemSkillFieldsSchema.parse(view === 'metadata' ? result : result.designSystem);
    expect(fields.skillMarkdown).toBeUndefined();
    const diagnostic = fields.skillDiagnostic;
    expect(diagnostic).toMatchObject({ code: 'skill_size_limit', actualBytes: size, limitBytes: MAX_DOCUMENT_BYTES });
    if (diagnostic?.code !== 'skill_size_limit') throw new Error('Expected an oversized skill continuation');
    expect(diagnostic.read.arguments.contentRevision).toBe(contentRevision);

    await writeSkill('# Changed before the first follow-up');
    const resolved = await call(diagnostic.read.tool, diagnostic.read.arguments);
    expect(resolved).toMatchObject({ contentRevision, chunk: {
      path: SNAPSHOT_SKILL_PATH, size, hash: hashBytes(source), content: expect.stringMatching(/^# Design rules\n/),
    } });
  });
});

test.each(['missing', 'corrupt', 'truncated', 'symlink'] as const)('rejects a %s oversized saved skill in all pinned system reads', async damage => {
  await withProjectSkill(async ({ fail, save, writeSkill }) => {
    const source = markdown.padEnd(MAX_DOCUMENT_BYTES + 1, 'x');
    await writeSkill(source);
    const { contentRevision, savedSkill } = await save();
    if (damage === 'truncated') await truncate(savedSkill, MAX_DOCUMENT_BYTES);
    else if (damage === 'corrupt') await writeFile(savedSkill, source.slice(0, -1) + 'y');
    else {
      await rm(savedSkill);
      if (damage === 'symlink') await symlink('system.json', savedSkill);
    }
    for (const view of ['authoring', 'legacy']) {
      expect(await fail('design_get_project_brief', { view, maxReferenceImages: 0, contentRevision })).toBe('snapshot_unavailable');
    }
    expect(await fail('design_get_design_system', { contentRevision })).toBe('snapshot_unavailable');
  });
});

test('local docs GET and catalog report the same revision after an edit to an oversized skill', async () => {
  const { dir, dsRoot, stateDir } = await seedTokenEditingSystem();
  const service = await createService({ stateDir, controlPort: 0, previewPort: 0, loopbackAutoAuth: true });
  try {
    await service.workspace.registerDesignSystem({ rootPath: dsRoot });
    const skill = path.join(dsRoot, 'SKILL.md');
    const checkRevisions = async () => {
      const response = await fetch(`${service.controlOrigin}/api/design-systems/${systemId}/docs`);
      expect(response.status).toBe(200);
      const { data } = z.object({ ok: z.literal(true), data: dsOverviewSchema }).parse(await response.json());
      expect(data.docs).toContainEqual(expect.objectContaining({ docPath: 'SKILL.md', unavailable: 'too_large' }));
      const catalog = await service.operations.execute('design_browse_design_system', { systemId, browser: { kind: 'catalog' } }, actor);
      expect(catalog).toMatchObject({ ok: true, data: { contentRevision: data.contentRevision } });
      return revisionSchema.parse(data.contentRevision);
    };
    const filler = 'x'.repeat(MAX_DOCUMENT_BYTES);
    await writeFile(skill, filler + 'a');
    const before = await checkRevisions();
    await writeFile(skill, filler + 'b');
    expect(await checkRevisions()).not.toBe(before);
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test.each(['detail:skill', 'project source chunks'] as const)('reconstructs a 4 MiB + 1 UTF-8 skill with bounded %s', async mode => {
  await withProjectSkill(async ({ stateDir, writeSkill, save, call, fail }) => {
    const size = 4 * 1024 * 1024 + 1, prefix = '\uFEFF# Multi-byte skill\n', line = 'é😀漢';
    const remaining = size - Buffer.byteLength(prefix), lineBytes = Buffer.byteLength(line);
    const body = prefix + line.repeat(Math.floor(remaining / lineBytes)) + 'x'.repeat(remaining % lineBytes);
    const expected = Buffer.from(body);
    const hash = hashBytes(expected);
    await writeSkill(body);
    const { contentRevision, savedSkill } = await save();
    const tool = mode === 'detail:skill' ? 'design_get_design_system' : 'design_get_context';
    const args = mode === 'detail:skill' ? { contentRevision, detail: 'skill' } :
      { contentRevision, detail: 'files', read: 'chunk', paths: [SNAPSHOT_SKILL_PATH] };
    const allocations = vi.spyOn(Buffer, 'alloc'), bufferedReads = vi.spyOn(paths, 'readProjectBytes');
    const persisted = async () => readdir(path.join(stateDir, 'resources')).catch(error => {
      if (!paths.isMissing(error)) throw error;
      return [];
    });
    const before = await persisted();
    let count = 0, cursor: string | undefined;
    try {
      const bytes = await readAllPages(async page => {
        const data = await call(tool, { ...args, ...page });
        const parsed = sourcePage.parse(data);
        expect(parsed.chunk).toMatchObject({ path: SNAPSHOT_SKILL_PATH, hash, size, encoding: 'utf8' });
        if (count++ === 0) cursor = parsed.nextCursor;
        return data;
      });
      expect(count).toBeGreaterThan(256);
      expect(hashBytes(bytes)).toBe(hash);
      expect(bytes.length).toBe(size);
      expect(bufferedReads.mock.calls.some(([, file]) => file.endsWith(SNAPSHOT_SKILL_PATH))).toBe(false);
      expect(allocations.mock.calls.every(([length]) => length <= 64 * 1024)).toBe(true);
      expect(await persisted()).toEqual(before);
      expect(cursor).toBeDefined();
      await writeFile(savedSkill, body.slice(0, -1) + 'y');
      expect(await fail(tool, { ...args, cursor })).toBe('snapshot_unavailable');
    } finally {
      allocations.mockRestore();
      bufferedReads.mockRestore();
    }
  });
});

test.each(['live', 'published'] as const)('omits a 4 MiB + 1 SKILL.md rule before reading its text in %s metadata', async mode => {
  await withProjectSkill(async ({ call, dsRoot, save, workspace, workingCopyId, writeSkill }) => {
    const size = 4 * 1024 * 1024 + 1;
    await writeSkill(markdown.padEnd(size, 'x'));
    const descriptor = path.join(dsRoot, 'system.json');
    const system = systemSchema.parse(JSON.parse(await readFile(descriptor, 'utf8')));
    system.rules.principles = { status: 'ready', path: SNAPSHOT_SKILL_PATH };
    await writeFile(descriptor, JSON.stringify(system));
    const { contentRevision } = await save();
    const metadata = mode === 'published' ? createDesignService(workspace, {
      publishedRevision: async () => contentRevision,
    }) : undefined;
    const readBytes = vi.spyOn(paths, 'readProjectBytes');
    const alloc = vi.spyOn(Buffer, 'alloc');
    try {
      // The live tool includes the skill diagnostic. The published metadata loader
      // is exercised with the same real saved revision and publication selector.
      const result = metadata
        ? await metadata.getSystem(workingCopyId, undefined, 'metadata')
        : await call('design_get_design_system', { contentRevision });
      expect(result).toMatchObject({ contentRevision, rules: { sections: expect.arrayContaining([expect.objectContaining({
        name: 'principles', path: SNAPSHOT_SKILL_PATH, structuralReady: false,
        diagnostics: [expect.objectContaining({ code: 'rule_size_limit' })],
      })]) } });
      if (!metadata) {
        const { skillDiagnostic } = designSystemSkillFieldsSchema.parse(result);
        expect(skillDiagnostic).toMatchObject({ actualBytes: size, limitBytes: MAX_DOCUMENT_BYTES, code: 'skill_size_limit' });
        if (!skillDiagnostic?.read) throw new Error('Missing skill continuation');
        expect(await call(skillDiagnostic.read.tool, skillDiagnostic.read.arguments)).toMatchObject({ chunk: { size, path: SNAPSHOT_SKILL_PATH } });
      } else {
        expect(await call('design_get_design_system', { detail: 'skill', contentRevision })).toMatchObject({ chunk: { size, path: SNAPSHOT_SKILL_PATH } });
      }
      expect(readBytes.mock.calls.some(([, file]) => file.endsWith(SNAPSHOT_SKILL_PATH))).toBe(false);
      expect(alloc.mock.calls.every(([length]) => length < size)).toBe(true);
    } finally { readBytes.mockRestore(); alloc.mockRestore(); }
  });
});

test('local docs GET rejects a browser-inadmissible skill before streaming any members', async () => {
  const { dir, dsRoot, stateDir } = await seedTokenEditingSystem();
  const service = await createService({ stateDir, controlPort: 0, previewPort: 0, loopbackAutoAuth: true });
  try {
    await service.workspace.registerDesignSystem({ rootPath: dsRoot });
    const skill = path.join(dsRoot, 'SKILL.md');
    await writeFile(skill, markdown);
    await truncate(skill, 16 * 1024 * 1024 + 1);
    const digest = vi.spyOn(paths, 'digestProjectFile');
    try {
      const response = await fetch(`${service.controlOrigin}/api/design-systems/${systemId}/docs`);
      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({ ok: false, error: { code: 'resource_limit' } });
      expect(digest).not.toHaveBeenCalled();
      expect(await service.operations.execute('design_browse_design_system', { systemId, browser: { kind: 'catalog' } }, actor))
        .toMatchObject({ ok: false, error: { code: 'resource_limit' } });
    } finally { digest.mockRestore(); }
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test.each(['project quota', 'free bytes', 'free inodes'] as const)('skill and topology checkpoints preflight %s before staging', async limit => {
  await withProjectSkill(async ({ projectRoot, writeSkill, call, fail, assertUnsaved }) => {
    await writeSkill(markdown);
    const first = await call('design_get_project_brief', { view: 'components' });
    const pin = systemSkillReadSchema.parse(first.skillRead);
    const history = path.join(projectRoot, '.system/history'), initial = await readdir(history);
    const savedManifest = path.join(projectRoot, historyPrefix(pin.arguments.contentRevision), 'manifest.json');
    const unchangedManifest = await readFile(savedManifest);
    const existing = path.join(projectRoot, historyPrefix(pin.arguments.contentRevision), 'files', SNAPSHOT_SKILL_PATH);
    await writeSkill(markdown + 'x');
    const unsavedRevision = await assertUnsaved();
    const info = await fs.lstat(existing);
    const volume = await fs.statfs(history);
    const stat = vi.spyOn(fs, 'lstat'), space = vi.spyOn(fs, 'statfs'), stage = vi.spyOn(fs, 'mkdir');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    stage.mockClear();
    if (limit === 'project quota') {
      const { lstat } = await vi.importActual<typeof fs>('node:fs/promises');
      stat.mockImplementation((target, options) => String(target).endsWith(existing.split('/.system/history')[1]!) && !options
        ? Promise.resolve(Object.assign(info, { blocks: 512 * 1024 * 1024 / 512 - 1 }))
        : lstat(target, options));
    } else {
      space.mockResolvedValue({ ...volume, ...(limit === 'free bytes' ? { bavail: 1 } : { ffree: 1 }) });
    }
    try {
      expect(await fail('design_get_project_brief', { view: 'components' })).toBe('export_storage_busy');
      const firstPage = await call('design_get_context', { detail: 'topology', limit: 1 });
      expect(firstPage).toMatchObject({ contentRevision: unsavedRevision, topologyIncomplete: true, warnings: expect.arrayContaining([expect.objectContaining({ code: 'checkpoint_unavailable' })]) });
      expect(firstPage.topology).toMatchObject({ canvases: [expect.anything()], pages: [], artboards: [] });
      expect(await fail('design_get_context', { detail: 'topology', limit: 1, topologyFallback: 'complete' })).toBe('invalid_input');
      expect(firstPage).not.toHaveProperty('nextCursor');
      expect(await call('design_get_system')).toMatchObject({ contentRevision: unsavedRevision, skillMarkdown: markdown + 'x' });
      expect(stage.mock.calls.some(([target]) => String(target).startsWith(`${history}/pending-`))).toBe(false);
      expect(await readdir(history)).toEqual(initial);
      expect(await readFile(savedManifest)).toEqual(unchangedManifest);
      expect((await fs.lstat(existing)).size).toBe(Buffer.byteLength(markdown));
    } finally { stat.mockRestore(); space.mockRestore(); stage.mockRestore(); warn.mockRestore(); }
  });
});
