import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BuildFiles } from '../../scripts/component-screen-inputs.mjs';
import { writeScreenOutputs } from '../../scripts/component-screen-writes.mjs';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

const roots: string[] = [];
const verify = async () => {};
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'helpra-screen-output-'));
  roots.push(root);
  await mkdir(path.join(root, 'src'));
  const files = new BuildFiles(root);
  const initial = ['src/a.html', 'src/b.css'];
  for (const file of initial) await writeFile(path.join(root, file), `old ${file}`, { mode: 0o640 });
  const changes = await Promise.all(initial.map(async (file) => ({ path: file, before: await files.capture(file), content: `new ${file}` })));
  return { root, files, changes };
}

afterEach(async () => {
  vi.mocked(rename).mockClear();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('component build output writes', () => {
  it('rolls back completed replacements if a later rename fails', async () => {
    const { root, files, changes } = await fixture();
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(rename).mockImplementationOnce(fs.rename).mockRejectedValueOnce(new Error('write failed'));
    await expect(writeScreenOutputs(files, changes, verify)).rejects.toThrow('write failed');
    expect(await readFile(path.join(root, 'src/a.html'), 'utf8')).toBe('old src/a.html');
    expect(await readFile(path.join(root, 'src/b.css'), 'utf8')).toBe('old src/b.css');
    const restored = await stat(path.join(root, 'src/a.html'));
    expect(restored.isFile()).toBe(true);
    if (process.platform !== 'win32') expect(restored.mode & 0o777).toBe(0o640);
    expect((await readdir(path.join(root, 'src'))).sort()).toEqual(['a.html', 'b.css']);
    expect(await readdir(path.join(root, '.system/local'))).not.toContain('source.lock');
  });

  it('preserves an intervening edit to a tracked input and leaves outputs untouched', async () => {
    const { root, files, changes } = await fixture();
    await writeFile(path.join(root, 'src/a.html.screen.json'), 'old recipe');
    await files.capture('src/a.html.screen.json');
    await expect(writeScreenOutputs(files, changes, async () => {
      await writeFile(path.join(root, 'src/a.html.screen.json'), 'new recipe');
    })).rejects.toThrow('Project file changed');
    expect(rename).not.toHaveBeenCalled();
    expect(await readFile(path.join(root, 'src/a.html.screen.json'), 'utf8')).toBe('new recipe');
    expect(await readFile(path.join(root, 'src/a.html'), 'utf8')).toBe('old src/a.html');
  });
});
