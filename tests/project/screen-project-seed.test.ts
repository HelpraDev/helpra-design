import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import pinnedTokens from '../../design-system/helpra/tokens.json' with { type: 'json' };
import { parseScreenConstants, SCREEN_CONSTANTS_PATH } from '../../src/contracts/screen-constants.js';
import { publicScreenPool } from '../../src/contracts/screen-palette.js';
import { jsonText } from '../../src/project/paths.js';
import { getTopology } from '../../src/project/format.js';
import { publicScreenPoolPath, readScreenPool } from '../../src/project/screen-definitions.js';
import { createWorkspaceService } from '../../src/project/workspace.js';
import type { TopologyInput } from '../../src/contracts/project.js';
import { privateReleaseMaterial } from '../fixtures/public-release.js';

const run = promisify(execFile);
const builder = fileURLToPath(new URL('../../scripts/build-component-screens.mts', import.meta.url));

it('seeds shared constants and rebuilds newly authored screens when they change', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-seed-screen-'));
  const root = path.join(directory, 'project');
  const workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
  try {
    let project = await workspace.openProject({ rootPath: root, create: true });
    let sequence = 0;
    const mutate = async (input: Omit<TopologyInput, 'workingCopyId' | 'operationId' | 'expectedRevision'>) => {
      await workspace.mutateTopology({
        workingCopyId: project.workingCopyId,
        expectedRevision: project.contentRevision,
        operationId: `create-${++sequence}`,
        ...input,
      });
      project = await workspace.getProject(project.workingCopyId);
      return getTopology(workspace, project.workingCopyId);
    };
    const reader = await workspace.openSnapshot(project.workingCopyId, undefined);
    const registry = await reader.readFile(SCREEN_CONSTANTS_PATH);
    const constants = parseScreenConstants(JSON.parse(registry.content));
    expect(constants['size.message-column-max-width']).toBe('760px');
    expect(registry.content).not.toMatch(privateReleaseMaterial);
    const pool = await reader.readFile(publicScreenPoolPath);
    expect(pool.content).toContain('[[hd-token:shadow.lift.light]]');
    expect(pool.content).toContain('[[hd-token:shadow.lift.dark]]');
    expect(pool.content).toContain('[[hd-token:color.card-bg.light]]');
    expect(pool.content).toContain('[[hd-token:color.logo-copper]]');
    expect(pool.content).toContain('[[hd-token:spacing.gap-card]]');
    expect(pool.content).toContain('[[hd-token:radius.card]]');
    expect(pool.content).toContain('[[hd-token:font-size.body-large]]');
    expect(pool.content).toContain('[[hd-token:size.control-height]]');
    expect(await readScreenPool(reader, publicScreenPoolPath)).toEqual(publicScreenPool);
    const lift = pinnedTokens.shadow.tokens.find(({ name }) => name === 'shadow-lift');
    expect(constants['shadow.lift.light']).toBe(lift?.value.light);
    expect(constants['shadow.lift.dark']).toBe(lift?.value.dark);

    const { pages: [page] } = await getTopology(workspace, project.workingCopyId);
    const userText = '[[hd-token:shadow.lift.light]]';
    const switchControl = { use: 'helpra.switch-on', slots: [[userText]] };
    const setting = { use: 'helpra.settings-row', slots: [[userText], ['Подпись'], [switchControl]] };
    const nav = { use: 'helpra.nav-item-active', slots: [[], [userText]] };
    const sidebar = { use: 'helpra.sidebar', slots: [['Навигация'], [nav]] };
    const outgoing = { use: 'helpra.chat-message-outgoing', slots: [[userText]] };
    const composer = { use: 'helpra.chat-composer', slots: [[userText]] };
    const screens = [
      { theme: 'light', component: { use: 'helpra.sidebar-layout', slots: [[sidebar], [setting]] } },
      { theme: 'dark', component: { use: 'helpra.chat', slots: [['Чат'], [outgoing], [composer]] } },
    ];
    for (const { component, theme } of screens) {
      await mutate({
        kind: 'create', entity: 'artboard', parentId: page?.value.id,
        value: { name: userText, theme, composition: { schemaVersion: 1, body: [component] } },
      });
    }
    const { artboards } = await getTopology(workspace, project.workingCopyId);
    expect(artboards).toHaveLength(2);
    const build = (...args: string[]) => run(process.execPath, ['--import', 'tsx', builder, root, ...args]);
    expect((await build('--check')).stdout).toContain('2 current output(s)');
    const newShadow = '0 7px 13px #0006';
    const newRadius = '11px';
    await writeFile(path.join(root, SCREEN_CONSTANTS_PATH), jsonText({
      ...constants,
      'shadow.lift.light': newShadow,
      'radius.control': newRadius,
      'radius.chat-bubble': '7px 7px 4px 7px',
      'size.switch-height': '24px',
      'size.sidebar-width': '252px',
      'size.focus-ring-width': '3px',
    }));
    await expect(build('--check')).rejects.toMatchObject({ stdout: expect.stringContaining('2 stale output(s)') });
    expect((await build()).stdout).toContain('2 rebuilt output(s)');
    expect((await build('--check')).stdout).toContain('2 current output(s)');

    for (const { value: board } of artboards) {
      const { content } = await workspace.readFile(project.workingCopyId, board.entrypoint.path);
      expect(content).toContain(`--hd-screen-lift:${newShadow};`);
      expect(content).toContain(`--hd-screen-lift:${constants['shadow.lift.dark']};`);
      expect(content).not.toContain(`--hd-screen-lift:${constants['shadow.lift.light']};`);
      expect(content).toContain(`--hd-screen-radius-control:${newRadius};`);
      expect(content).toContain('border-radius:var(--hd-screen-radius-control)');
      expect(content).toContain(board.theme === 'light' ? 'class="hd-screen-nav-item" aria-current="page"' : 'class="hd-screen-composer__shell"');
      expect(content).toContain(board.theme === 'light' ? 'class="hd-screen-switch"' : 'hd-screen-chat-message--outgoing">');
      expect(content).toContain('grid-template-columns:252px minmax(0,1fr)');
      expect(content).toContain('inline-size:38px;block-size:24px');
      expect(content).toContain('border-radius:7px 7px 4px 7px');
      expect(content).toContain('outline:3px solid var(--hd-screen-focus-ring)');
      expect(content).toContain(`${userText}<`);
      expect(board.name).toBe(userText);
    }
  } finally {
    await workspace.close();
    await rm(directory, { recursive: true, force: true });
  }
});
