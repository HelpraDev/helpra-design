import { exec, execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { operationSchemas } from '../../src/contracts/operations.js';
import { AGENT_SKILL_FILES, EXTRACTION_GUIDE } from '../../src/guide/guide.constants.js';

const run = promisify(execFile);
const bundled = new URL('../../skills/helpra-design/SKILL.md', import.meta.url);
const bundledReference = new URL(EXTRACTION_GUIDE, bundled);
const marker = '<!-- helpra-design-skill:managed -->\n';
const packResult = z.tuple([z.object({ filename: z.string().regex(/^[\w.-]+\.tgz$/) })]);
const manifest = z.object({ scripts: z.object({ postinstall: z.string().optional() }).optional() });

function linkedReferences(skill: string): string[] {
  return [...skill.matchAll(/\]\((references\/[^)]+\.md)\)/g)].map(match => match[1] ?? '');
}

test('the installed tarball CLI loads the skill and every reference it links to', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-skill-package-'));
  try {
    const { stdout } = await promisify(exec)('npm pack --ignore-scripts --json', {
      env: { ...process.env, npm_config_pack_destination: directory }, maxBuffer: 8 * 1024 * 1024,
    });
    const [{ filename }] = packResult.parse(JSON.parse(stdout));
    const installed = path.join(directory, 'node_modules', '@helpra', 'design');
    await mkdir(installed, { recursive: true });
    await run('tar', ['-xzf', path.join(directory, filename), '--strip-components', '1', '-C', installed]);
    // Reuse dependencies without a registry request. The bin, dist, manifest,
    // and skill assets come from the tarball.
    await symlink(path.resolve('node_modules'), path.join(installed, 'node_modules'), 'junction');
    const pkg = manifest.parse(JSON.parse(await readFile(path.join(installed, 'package.json'), 'utf8')));
    expect(pkg.scripts?.postinstall).toBeUndefined();
    const source = path.join(installed, 'skills', 'helpra-design');
    const home = path.join(directory, 'home');
    const target = path.join(home, '.codex', 'skills', 'helpra-design');
    await mkdir(home);
    const bin = path.join(installed, 'bin', 'helpra-design.mjs');
    const cli = (...args: string[]) => run(process.execPath, [bin, 'skills', 'install', '--agents', 'codex', ...args], {
      cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 10_000,
    });
    await expect(cli('--status')).resolves.toMatchObject({ stdout: 'codex: not detected, not installed\n' });
    await expect(cli()).resolves.toMatchObject({ stdout: 'codex: not detected, installed\n' });
    await expect(cli('--status')).resolves.toMatchObject({ stdout: 'codex: detected, installed\n' });
    const members = ['SKILL.md', ...linkedReferences(await readFile(path.join(target, 'SKILL.md'), 'utf8'))];
    expect(members.sort()).toEqual([...AGENT_SKILL_FILES].sort());
    for (const member of members) {
      const contents = await readFile(path.join(target, member), 'utf8');
      expect(contents).toContain(marker);
      expect(contents.replace(marker, '')).toBe((await readFile(path.join(source, member), 'utf8')).replace(/\r\n?/g, '\n'));
    }
    await expect(cli('--uninstall')).resolves.toMatchObject({ stdout: 'codex: detected, removed\n' });
    await expect(cli('--status')).resolves.toMatchObject({ stdout: 'codex: detected, not installed\n' });
    for (const member of members) await expect(lstat(path.join(target, member))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 30_000);

test('the canonical skill has valid standalone English instructions and registered MCP names', async () => {
  const text = (await readFile(bundled, 'utf8')).replace(/\r\n/g, '\n');
  const reference = await readFile(bundledReference, 'utf8');
  expect(text).toMatch(/^---\nname: helpra-design\ndescription: [^\n]+\n---\n/);
  expect(text.trimEnd().split('\n').length).toBeGreaterThanOrEqual(80);
  expect(text.trimEnd().split('\n').length).toBeLessThanOrEqual(120);
  const references = AGENT_SKILL_FILES.filter(member => member !== 'SKILL.md');
  expect(linkedReferences(text).sort()).toEqual([...references].sort());
  const bundle = [text, ...await Promise.all(references.map(member => readFile(new URL(member, bundled), 'utf8')))].join('\n');
  expect(bundle).not.toMatch(/(?:```(?:sh|bash)|npm exec|curl --|raw HTTP)/i);
  expect(bundle).not.toMatch(/\p{Script=Cyrillic}/u);
  for (const name of bundle.match(/\bdesign_[a-z_]+\b/g) ?? []) expect(operationSchemas).toHaveProperty(name);
  for (const name of ['design_get_project_brief', 'design_query_graph', 'design_set_artboard_reference', 'design_validate',
    'design_render', 'design_screenshot_artboard', 'design_set_artboard_approval', 'design_reply_comment', 'design_mark_addressed']) {
    expect(text).toContain(name);
  }
  expect(text).toContain(`[the extraction workflow](${EXTRACTION_GUIDE})`);
  expect(text).toContain('extract-taste');
  expect(text).toContain('Inspect a sibling page before creating a mockup.');
  const creation = text.split('## Create or edit mockups')[1]?.split('\n## ')[0];
  const completion = text.split('## Verify and submit for review')[1]?.split('\n## ')[0];
  const comments = text.split('## Close the loop on comments')[1] ?? '';
  expect(creation).toContain('Always send every new, edited, or otherwise affected mockup to the review queue');
  expect(creation).toContain('Set `pending_approval` via MCP');
  expect(completion).toContain('with `status: "pending_approval"`');
  expect(completion).toContain('for every affected artboard');
  expect(completion).toContain('Include all new artboards and artboards affected by shared edits');
  for (const guide of [completion ?? '', reference]) {
    expect(guide).toContain('`colorScheme`');
    expect(guide).not.toMatch(/theme:\s*"(?:light|dark)"/);
  }
  expect(comments).toMatch(/design_reply_comment[\s\S]+After posting the reply, run `design_validate` with `visual: true`[\s\S]+design_mark_addressed/);
  expect(reference).toMatch(/every affected artboard[\s\S]+design_set_artboard_approval` with `status: "pending_approval"`/);
  for (const term of ['computed styles', 'Color and surfaces', 'Typography', 'Spacing and shape', 'Interactive states',
    'Visual grammar', 'system.json', 'DTCG', 'tokens.json', 'design_upsert_ds_doc', 'design_upsert_design_system_component',
    'isReference: true', 'Require zero errors', 'design_render', 'light and dark']) expect(reference).toContain(term);
});
