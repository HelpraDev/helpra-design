import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { isMissing } from '../../src/project/paths.js';

const entry = fileURLToPath(new URL('./t3code-cli.mjs', import.meta.url));
const sendsSchema = z.array(z.object({ id: z.string(), args: z.array(z.string()), body: z.string() }));
const commandsSchema = z.array(z.object({ action: z.string(), args: z.array(z.string()), cwd: z.string() }));
export type T3Fixture = Awaited<ReturnType<typeof t3Fixture>>;
export const alpha = 'thread-fixture-alpha';
export const beta = 'thread-fixture-beta';

export async function t3Fixture(root: string) {
  const directory = path.join(root, 't3 fixture');
  await mkdir(directory, { recursive: true });
  async function readLog(file: string) {
    const text = await readFile(path.join(directory, file), 'utf8').catch(error => {
      if (isMissing(error)) return '';
      throw error;
    });
    return text.trim().split('\n').filter(Boolean).map((line): unknown => JSON.parse(line));
  }
  const configure = (settings: Record<string, unknown> = {}) => writeFile(path.join(directory, 'settings.json'), JSON.stringify(settings));
  await configure();
  return {
    directory, configure,
    env: { ...process.env, T3_CLI_COMMAND: entry, T3_BASE_DIR: directory, HELPRA_TEST_T3_STATE: directory, DESIGN_T3_ENABLED: '1' },
    sends: async () => sendsSchema.parse(await readLog('sends.jsonl')),
    commands: async () => commandsSchema.parse(await readLog('commands.jsonl')),
  };
}
