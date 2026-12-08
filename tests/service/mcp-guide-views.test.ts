import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { DesignError } from '../../src/contracts/common.js';
import { guideContentSchema } from '../../src/contracts/operations.js';
import { EXTRACTION_GUIDE, GUIDE_FILES, GUIDE_URI } from '../../src/guide/guide.constants.js';
import { createLocalGuide, readGuideBundle } from '../../src/guide/bundle.js';
import { ergonomicsFixture } from './mcp-ergonomics.fixture.js';

const success = z.object({ ok: z.literal(true), data: guideContentSchema });
describe('compact validated guide views over real in-memory MCP', () => {
 let f: Awaited<ReturnType<typeof ergonomicsFixture>>;
 beforeAll(async () => { f = await ergonomicsFixture(); });
 afterEach(() => vi.restoreAllMocks());
 afterAll(async () => f?.close());
 test('default is compact, full/resource and all exact sections share one identity', async () => {
  const bundle = await createLocalGuide()();
  const resource = z.object({ contents: z.array(z.object({ text: z.string(), _meta: z.object({ guide: z.unknown() }) })) }).parse(await f.client.readResource({ uri: GUIDE_URI }));
  const compact = await f.call('design_get_guide', {}), full = await f.call('design_get_guide', { view: 'full' });
  expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(4096);
  const compactData = success.parse(JSON.parse(compact.content[0]?.text ?? '{}')).data;
  const fullData = success.parse(JSON.parse(full.content[0]?.text ?? '{}')).data;
  expect(compactData.text).toBe(await readFile('skills/helpra-design/SKILL.md', 'utf8'));
  expect(Buffer.byteLength(compactData.text)).toBeLessThan(4096);
  expect(compactData.text).toContain('design_get_project_brief');
  expect(compactData.text).toContain('designing-screens');
  expect(compactData.text).toContain('design_query_graph({workingCopyId,contentRevision,kind:"artboard",query:"screen name"})');
  expect(GUIDE_FILES).toContain('references/designing-screens.md');
  expect(compactData.guide).toEqual(bundle.identity); expect(fullData.guide).toEqual(bundle.identity);
  expect(fullData.text).toBe(resource.contents[0]?.text); expect(fullData.text).toBe(bundle.text);
  const index = success.parse(JSON.parse((await f.call('design_get_guide', { view: 'index' })).content[0]?.text ?? '{}')).data;
  for (const file of GUIDE_FILES) {
   const id = file === 'SKILL.md' ? 'workflow' : file.slice('references/'.length, -3);
   expect(index.text).toContain(`${id}: ${file}`);
   const section = success.parse(JSON.parse((await f.call('design_get_guide', { view: 'section', section: id })).content[0]?.text ?? '{}')).data;
   const text = await readFile(path.join('skills/helpra-design', file), 'utf8');
   expect(section.text).toBe(text); expect(section.guide).toEqual(bundle.identity);
   if (id === 'designing-screens') {
    expect(section.text).toContain('components/screen-pool.json');
    expect(section.text).toContain('kind: "compose"');
   }
   expect(fullData.text).toContain(`## ${file}\n\n${text}`);
  }
  for (const kind of ['human', 'agent'] as const) {
   const result = await f.operations.execute('design_get_guide', { view: 'full' }, { kind, trustedLocal: false });
   expect(result).toEqual({ ok: true, data: fullData });
  }
 });
 test('serves a CRLF checkout as LF within the default MCP budget', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-crlf-guide-'));
  try {
   await cp('skills/helpra-design', directory, { recursive: true });
   const skill = path.join(directory, 'SKILL.md');
   const expected = (await readFile(skill, 'utf8')).replace(/\r\n?/g, '\n');
   await writeFile(skill, expected);
   const lf = await readGuideBundle(directory);
   await writeFile(skill, expected.replace(/\n/g, '\r\n'));
   const bundle = await readGuideBundle(directory);
   expect(bundle.identity.sha256).not.toBe(lf.identity.sha256);
   vi.spyOn(f.design, 'getGuide').mockResolvedValue(bundle);
   const compact = await f.call('design_get_guide', {});
   expect(compact.isError).toBe(false);
   expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThanOrEqual(4096);
   expect(success.parse(JSON.parse(compact.content[0]?.text ?? '{}')).data.text).toBe(expected);
  } finally { await rm(directory, { recursive: true, force: true }); }
 });
 test('unknown sections/fields fail strict validation and all remote mutation denials remain', async () => {
  for (const input of [{ uri: GUIDE_URI }, { path: '../../etc/passwd' }, { view: 'section', section: '../SKILL.md' }, { section: 'workflow' }, { view: 'section' }, { view: 'full', section: 'workflow' }]) {
   expect(JSON.parse((await f.call('design_get_guide', input)).content[0]?.text ?? '{}')).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  }
  const tools = (await f.client.listTools()).tools;
  expect(tools).toHaveLength(26); expect(tools.find(tool => tool.name === 'design_get_guide')?.description).toContain('compact validated workflow');
  expect(tools.find(tool => tool.name === 'design_get_design_system')?.annotations).toMatchObject({ readOnlyHint: true });
  expect(tools.find(tool => tool.name === 'design_get_system_catalog')?.annotations).toMatchObject({ readOnlyHint: true });
  for (const kind of ['agent', 'human'] as const) expect(await f.operations.execute('design_apply_changes', {}, { kind, trustedLocal: false })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
 });
 test('provider failure, invalid identity/full text or missing section cannot serve a stale success', async () => {
  const bundle = await createLocalGuide()(), provider = vi.spyOn(f.design, 'getGuide');
  expect((await f.call('design_get_guide', {})).isError).toBe(false);
  provider.mockRejectedValueOnce(new DesignError('publication_invalid', 'No validated guide'));
  expect(JSON.parse((await f.call('design_get_guide', {})).content[0]?.text ?? '{}')).toMatchObject({ ok: false, error: { code: 'publication_invalid' } });
  for (const invalid of [{ ...bundle, text: '' }, { ...bundle, identity: { ...bundle.identity, sha256: 'invalid' } }, { ...bundle, sections: [] }, { ...bundle, sections: bundle.sections?.filter(section => section.id !== 'workflow') }]) {
   provider.mockResolvedValueOnce(invalid);
   expect(JSON.parse((await f.call('design_get_guide', {})).content[0]?.text ?? '{}')).toMatchObject({ ok: false, error: { code: 'publication_invalid' } });
  }
  expect((await f.call('design_get_guide', {})).isError).toBe(false);
 });
});

test('previously published guides keep their original members and new guides require the extraction reference', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'helpra-published-guide-'));
 try {
  await cp('skills/helpra-design', directory, { recursive: true });
  await rm(path.join(directory, EXTRACTION_GUIDE));
  const commit = 'a'.repeat(40);
  await expect(readGuideBundle(directory, commit)).rejects.toMatchObject({ code: 'publication_invalid' });
  await writeFile(path.join(directory, 'SKILL.md'), '# Previously published workflow\n');
  const bundle = await readGuideBundle(directory, commit);
  expect(bundle.identity.version).toBe(`git:${commit}`);
  expect(bundle.sections?.map(section => section.path)).toEqual(GUIDE_FILES.filter(file => file !== EXTRACTION_GUIDE));
 } finally { await rm(directory, { recursive: true, force: true }); }
});
