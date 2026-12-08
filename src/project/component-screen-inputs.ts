import { lstat, readdir } from 'node:fs/promises';
import { posix } from 'node:path';
import { z } from 'zod';
import { relativePathSchema } from '../contracts/common.js';
import { DesignError } from '../contracts/design-error.js';
import type { FileContent, RevisionRecord } from '../contracts/project.js';
import { hashBytes, isDesignSystemPath, isForbiddenSourcePath, isMissing, readProjectBytes, resolveProjectPath } from './paths.js';
import { isScreenStylesheetTemplate } from './screen-styles.js';
import { createSnapshotReader } from './snapshot-reader.js';
import { readDescriptor } from './snapshot-topology.js';
import { inspectScreenPath, readScreenFileVersion, screenConflict, statVersion, type ScreenFileVersion } from './component-screen-versions.js';

export interface ExistingFile extends ScreenFileVersion {
  bytes: Buffer;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function textSource(file: string, bytes: Buffer): string {
  try { return utf8.decode(bytes); } catch {
    throw new DesignError('invalid_input', 'Expected UTF-8 source text', { path: file });
  }
}

export async function existingFile(root: string, file: string, designSystemRoot?: string): Promise<ExistingFile | null> {
  const filename = await resolveProjectPath(root, file, { designSystemRoot });
  try {
    const stat = await lstat(filename, { bigint: true });
    if (!stat.isFile()) throw new DesignError('forbidden_path', 'Expected an ordinary file', { path: file });
    if (stat.size > 64n * 1024n * 1024n) throw new DesignError('invalid_input', 'Source file exceeds 64 MiB limit', { path: file });
    const bytes = await readProjectBytes(root, file, false, Number(stat.size), undefined, designSystemRoot);
    const identity = statVersion(stat);
    if (statVersion(await lstat(filename, { bigint: true })) !== identity) {
      throw screenConflict('Project file changed while preparing the build. Run again.', file);
    }
    return { bytes, identity, hash: hashBytes(bytes), mode: Number(stat.mode & 0o777n) };
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export class BuildFiles {
  private readonly files = new Map<string, Promise<ExistingFile | null>>();
  private readonly outputs = new Map<string, Promise<ExistingFile | null>>();
  private readonly externalStylesheets = new Map<string, { root: string; pending: Promise<ExistingFile | null> }>();
  constructor(readonly root: string) {}

  capture(file: string): Promise<ExistingFile | null> {
    let pending = this.files.get(file);
    if (!pending) {
      pending = this.outputs.get(file) ?? existingFile(this.root, file);
      this.files.set(file, pending);
    }
    return pending;
  }

  captureOutput(file: string): Promise<ExistingFile | null> {
    const pending = this.files.get(file) ?? this.outputs.get(file) ?? existingFile(this.root, file);
    this.outputs.set(file, pending);
    return pending;
  }

  hasOutput(file: string): boolean {
    return this.outputs.has(file);
  }

  captureStylesheet(file: string, designSystemRoot?: string): Promise<ExistingFile | null> {
    if (!designSystemRoot || !isDesignSystemPath(file)) return this.capture(file);
    const pending = existingFile(this.root, file, designSystemRoot);
    this.externalStylesheets.set(file, { root: designSystemRoot, pending });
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

  async prepareVerification(written: ReadonlyMap<string, ScreenFileVersion> = new Map()): Promise<(verifyDirectories: () => void) => void> {
    const versions = await Promise.all([
      ...[...this.files].map(async ([file, pending]) => ({ file, before: await pending, designSystemRoot: undefined })),
      ...[...this.outputs].filter(([file]) => !this.files.has(file) || written.has(file)).map(async ([file, pending]) =>
        ({ file, before: written.get(file) ?? await pending, designSystemRoot: undefined })),
      ...[...this.externalStylesheets].map(async ([file, { root, pending }]) => ({ file, before: await pending, designSystemRoot: root })),
    ]);
    const verifyFileStats = () => {
      for (const { file, before, designSystemRoot } of versions) {
        const current = inspectScreenPath(this.root, file, { designSystemRoot }).stat;
        if ((current ? statVersion(current) : undefined) !== before?.identity) {
          throw screenConflict('Project file changed while preparing the build. Run again.', file);
        }
      }
    };
    return verifyDirectories => {
      for (const { file, before, designSystemRoot } of versions) {
        const { version: current } = readScreenFileVersion(this.root, file, designSystemRoot);
        if (before?.identity !== current?.identity || before?.hash !== current?.hash || before?.mode !== current?.mode) {
          throw screenConflict('Project file changed while preparing the build. Run again.', file);
        }
      }
      // Catch edits to an early file during the metadata pass and membership changes during either pass.
      verifyDirectories();
      verifyFileStats();
      verifyDirectories();
      verifyFileStats();
      verifyDirectories();
    };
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
    if (!await files.captureStylesheet(file, designSystemRoot)) {
      throw new DesignError('missing_reference', 'В проекте отсутствует доступная таблица стилей компонента.', { path: file });
    }
  }
}

export async function scanTemplateInventory(root: string, roots: readonly string[]) {
  const directories = new Map<string, string | null>();
  const visited = new Set<string>();
  const sources = new Set<string>();
  const changed = (file: string) => screenConflict('Project template inventory changed while preparing the build. Run again.', file);
  async function visit(relative: string, declaredRoot = false): Promise<void> {
    if (visited.has(relative) || isForbiddenSourcePath(relative)) return;
    visited.add(relative);
    const filename = await resolveProjectPath(root, relative);
    const stat = await lstat(filename, { bigint: true }).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
      if (!declaredRoot) throw changed(relative);
    });
    // A portable checkout can omit declared roots that contain no files.
    if (!stat) { directories.set(relative, null); return; }
    if (isRecipe(relative) || isScreenStylesheetTemplate(relative) || isArchive(relative)) {
      if (!stat.isFile()) throw new DesignError('forbidden_path', 'Expected an ordinary template file', { path: relative });
      sources.add(relative);
    } else if (stat.isDirectory()) {
      directories.set(relative, statVersion(stat));
      const children = await readdir(filename).catch((error: unknown) => {
        if (isMissing(error)) throw changed(relative);
        throw error;
      });
      for (const child of children) await visit(`${relative}/${child}`);
    }
  }
  for (const relative of roots) await visit(relative, true);
  const assertUnchanged = () => {
    for (const [file, before] of directories) {
      const { stat } = inspectScreenPath(root, file);
      if ((stat?.isDirectory() ? statVersion(stat) : null) !== before || stat && !stat.isDirectory()) throw changed(file);
    }
  };
  assertUnchanged();
  return { templates: [...sources].sort(), assertUnchanged };
}

export async function discoverTemplates(root: string, roots: readonly string[]): Promise<string[]> {
  return (await scanTemplateInventory(root, roots)).templates;
}

export function buildErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const details = error instanceof DesignError ? error.details : undefined;
  if (details && typeof details === 'object' && 'path' in details && typeof details.path === 'string') {
    return `${details.path}: ${message}`;
  }
  return message;
}
