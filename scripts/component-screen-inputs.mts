import { constants } from 'node:fs';
import { access, lstat, readdir } from 'node:fs/promises';
import { posix } from 'node:path';
import { z } from 'zod';
import { relativePathSchema } from '../src/contracts/common.js';
import { DesignError } from '../src/contracts/design-error.js';
import type { FileContent, RevisionRecord } from '../src/contracts/project.js';
import { hashBytes, isDesignSystemPath, isForbiddenSourcePath, isMissing, readProjectBytes, resolveProjectPath } from '../src/project/paths.js';
import { isScreenStylesheetTemplate } from '../src/project/screen-styles.js';
import { createSnapshotReader } from '../src/project/snapshot-reader.js';
import { readDescriptor } from '../src/project/snapshot-topology.js';

export interface ExistingFile {
  bytes: Buffer;
  hash: string;
  mode: number;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function textSource(file: string, bytes: Buffer): string {
  try { return utf8.decode(bytes); } catch {
    throw new DesignError('invalid_input', 'Expected UTF-8 source text', { path: file });
  }
}

export async function existingFile(root: string, file: string): Promise<ExistingFile | null> {
  const filename = await resolveProjectPath(root, file);
  try {
    const stat = await lstat(filename);
    if (!stat.isFile()) throw new DesignError('forbidden_path', 'Expected an ordinary file', { path: file });
    if (stat.size > 64 * 1024 * 1024) throw new DesignError('invalid_input', 'Source file exceeds 64 MiB limit', { path: file });
    const bytes = await readProjectBytes(root, file, false, stat.size);
    return { bytes, hash: hashBytes(bytes), mode: stat.mode & 0o777 };
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export class BuildFiles {
  private readonly files = new Map<string, Promise<ExistingFile | null>>();
  constructor(readonly root: string) {}

  capture(file: string): Promise<ExistingFile | null> {
    let pending = this.files.get(file);
    if (!pending) {
      pending = existingFile(this.root, file);
      this.files.set(file, pending);
    }
    return pending;
  }

  async readFile(file: string): Promise<FileContent> {
    const entry = await this.capture(file);
    if (!entry) throw new DesignError('missing_reference', 'Required project file is missing', { path: file });
    return { path: file, content: textSource(file, entry.bytes), hash: entry.hash };
  }

  async reader(paths: readonly string[]) {
    const files: RevisionRecord['files'] = [];
    for (const path of paths) {
      const entry = await this.capture(path);
      if (!entry) continue;
      textSource(path, entry.bytes);
      files.push({ path, hash: entry.hash, size: entry.bytes.length });
    }
    return createSnapshotReader(this.root, {
      available: false,
      contentRevision: hashBytes(JSON.stringify(files.map(({ path, hash }) => ({ path, hash })))),
      files,
      createdAt: new Date().toISOString(),
      coverage: { complete: false, known: files.length, unknown: 1, warnings: [] },
    });
  }

  async assertUnchanged(): Promise<void> {
    for (const [path, pending] of this.files) {
      const before = await pending;
      const current = await existingFile(this.root, path);
      if (before?.hash !== current?.hash || before?.mode !== current?.mode) {
        throw new DesignError('source_conflict', 'Project file changed while preparing the build. Run again.', { path });
      }
    }
  }
}

export const isRecipe = (file: string): boolean => file.endsWith('.screen.json');
export const isArchive = (file: string): boolean => posix.dirname(file) === 'components'
  && posix.basename(file).startsWith('archive-pool-') && file.endsWith('.json');

const paletteStylesheetsSchema = z.object({
  schemaVersion: z.literal(1),
  components: z.array(z.object({
    stylesheets: z.array(relativePathSchema).default([]),
  })),
});

export async function validatePaletteStylesheets(
  files: BuildFiles,
  palettePath: string,
  generatedStylesheets: ReadonlySet<string>,
  resolveDesignSystemRoot: () => Promise<string | undefined>,
): Promise<void> {
  if (!await files.capture(palettePath)) return;
  const { components } = await readDescriptor(files, palettePath, paletteStylesheetsSchema);
  const stylesheets = [...new Set(components.flatMap(component => component.stylesheets))];
  const designSystemRoot = stylesheets.some(isDesignSystemPath) ? await resolveDesignSystemRoot() : undefined;
  for (const file of stylesheets) {
    if (generatedStylesheets.has(file)) continue;
    const filename = await resolveProjectPath(files.root, file, { designSystemRoot });
    const stat = await lstat(filename).catch((error: unknown) => { if (!isMissing(error)) throw error; });
    if (!stat?.isFile()) {
      throw new DesignError('missing_reference', 'В проекте отсутствует доступная таблица стилей компонента.', { path: file });
    }
    await access(filename, constants.R_OK);
  }
}

export async function discoverTemplates(root: string, roots: readonly string[]): Promise<string[]> {
  const visited = new Set<string>();
  const sources = new Set<string>();
  async function visit(relative: string, declaredRoot = false): Promise<void> {
    if (visited.has(relative) || isForbiddenSourcePath(relative)) return;
    visited.add(relative);
    const filename = await resolveProjectPath(root, relative);
    const stat = await lstat(filename).catch((error: unknown) => {
      if (!declaredRoot || !isMissing(error)) throw error;
    });
    // A portable checkout can omit declared roots that contain no files.
    if (!stat) return;
    if (isRecipe(relative) || isScreenStylesheetTemplate(relative) || isArchive(relative)) {
      if (!stat.isFile()) throw new DesignError('forbidden_path', 'Expected an ordinary template file', { path: relative });
      sources.add(relative);
    } else if (stat.isDirectory()) {
      for (const child of await readdir(filename)) await visit(`${relative}/${child}`);
    }
  }
  for (const relative of roots) await visit(relative, true);
  return [...sources].sort();
}

export function buildErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const details = error instanceof DesignError ? error.details : undefined;
  if (details && typeof details === 'object' && 'path' in details && typeof details.path === 'string') {
    return `${details.path}: ${message}`;
  }
  return message;
}
