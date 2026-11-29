import { DesignError } from '../contracts/common.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import type { ScreenPool } from '../contracts/screen-recipe.js';
import { parseScreenConstants, resolveScreenConstants, SCREEN_CONSTANTS_PATH, type ScreenConstants } from '../contracts/screen-constants.js';
import { hashBytes } from './paths.js';

export const publicScreenPoolPath = 'components/screen-pool.json';
export const screenRecipePath = (entrypoint: string): string => `${entrypoint}.screen.json`;
export const archivedScreenPoolPath = (id: string): string => `components/archive-pool-${hashBytes(id).slice(7, 9)}.json`;

export async function readScreenJson(reader: SnapshotReader, path: string): Promise<unknown> {
  if (!reader.members.has(path)) throw new DesignError('missing_reference', 'Missing screen source', { path });
  const { content } = await reader.readFile(path);
  try {
    return JSON.parse(content);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new DesignError('invalid_screen_composition', 'Некорректный JSON авторского источника.', { path });
  }
}

const constantsByRevision = new WeakMap<SnapshotReader, Promise<ScreenConstants>>();
export function readScreenConstants(reader: SnapshotReader): Promise<ScreenConstants> {
  let pending = constantsByRevision.get(reader);
  if (!pending) {
    pending = reader.members.has(SCREEN_CONSTANTS_PATH)
      ? readScreenJson(reader, SCREEN_CONSTANTS_PATH).then(parseScreenConstants)
      : Promise.resolve({});
    constantsByRevision.set(reader, pending);
  }
  return pending;
}

export async function readScreenPool(reader: SnapshotReader, path: string): Promise<ScreenPool> {
  const [input, constants] = await Promise.all([readScreenJson(reader, path), readScreenConstants(reader)]);
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new DesignError('invalid_screen_composition', 'Некорректный пул компонентов.', { path });
  }
  const pool: Record<string, string[]> = Object.create(null);
  for (const [id, parts] of Object.entries(input)) {
    if (!id.length || id.length > 256 || !Array.isArray(parts) || !parts.length || !parts.every((part: unknown) => typeof part === 'string')) {
      throw new DesignError('invalid_screen_composition', 'Некорректное определение компонента.', { path, id });
    }
    pool[id] = parts.map((part: string) => resolveScreenConstants(part, constants));
  }
  return pool;
}
