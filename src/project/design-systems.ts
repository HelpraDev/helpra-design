import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DesignError, idSchema } from '../contracts/common.js';
import type { DesignSystemCatalogItem, DesignSystemRef, DesignSystemRegistryEntry, ExternalDesignSystemPin } from '../contracts/project.js';
import { systemSchema, type System } from '../contracts/system.js';
import { canonicalTreeSha256, designSystemTreeMembers } from '../publication/digests.js';
import { parseDescriptor } from './format.js';
import { inspectGitRepository } from './git.js';
import { isMissing, jsonText, readProjectBytes, replaceFile, validateCanonicalDirectory } from './paths.js';

export { DEFAULT_DESIGN_HOME as DEFAULT_DESIGN_STATE_DIR } from './design-workspace.js';

const designSystemEntrySchema = z.strictObject({
  systemId: idSchema,
  name: z.string().min(1),
  rootPath: z.string().min(1),
  gitRoot: z.string().optional(),
  remote: z.string().min(1).optional(),
  lastOpenedAt: z.string(),
});

const designSystemsRegistrySchema = z.strictObject({
  schemaVersion: z.literal(1),
  systems: z.array(designSystemEntrySchema),
});

export interface ValidatedDesignSystem {
  rootPath: string;
  system: System;
}

/** Reads a design-system descriptor at its canonical path. Explicit registration can normalize a new path. */
export async function validateDesignSystemRoot(rootPath: string, expectedSystemId?: string, { registering = false } = {}): Promise<ValidatedDesignSystem> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await validateCanonicalDirectory(rootPath, { requireCanonical: !registering });
  } catch (error) {
    if (isMissing(error)) throw new DesignError('missing_reference', 'Design system directory does not exist', { rootPath });
    throw error;
  }
  let rawBytes: Buffer;
  try {
    rawBytes = await readProjectBytes(canonicalRoot, 'system.json');
  } catch (error) {
    if (isMissing(error)) throw new DesignError('missing_reference', 'Design system is missing system.json', { path: 'system.json' });
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString('utf8'));
  } catch {
    throw new DesignError('invalid_input', 'Design system system.json is invalid JSON', { path: 'system.json' });
  }
  const system = parseDescriptor(parsed, 'system.json', systemSchema);
  if (expectedSystemId && system.id !== expectedSystemId) {
    throw new DesignError('invalid_input', `Design system ID "${system.id}" does not match expected "${expectedSystemId}"`, {
      expectedSystemId,
      actualSystemId: system.id,
    });
  }
  return { rootPath: canonicalRoot, system };
}

/** Computes a portable lightweight pin for an external Git-backed design system. */
export async function computeDesignSystemPin(designSystemRoot: string, systemId: string): Promise<ExternalDesignSystemPin | undefined> {
  const git = await inspectGitRepository(designSystemRoot);
  if (!git.gitCommit) return undefined;
  const members = await designSystemTreeMembers(designSystemRoot);
  return {
    systemId,
    commitSha: git.gitCommit,
    treeSha256: canonicalTreeSha256(members),
  };
}

/** Enriches a registry entry with live Git metadata, availability and connected projects. */
export async function describeDesignSystem(
  entry: DesignSystemRegistryEntry,
  connectedProjects: { workingCopyId: string; projectId: string; name: string }[],
): Promise<DesignSystemCatalogItem> {
  try {
    const validated = await validateDesignSystemRoot(entry.rootPath, entry.systemId);
    const git = await inspectGitRepository(validated.rootPath);
    return {
      ...entry,
      rootPath: validated.rootPath,
      ...(git.gitRoot ? { gitRoot: git.gitRoot } : {}),
      ...(entry.remote ?? git.remote ? { remote: entry.remote ?? git.remote } : {}),
      ...(git.branch ? { branch: git.branch } : {}),
      ...(git.gitCommit ? { gitCommit: git.gitCommit } : {}),
      available: true,
      connectedProjects,
    };
  } catch (error) {
    return {
      ...entry,
      available: false,
      error: error instanceof Error ? error.message : 'Design system is unavailable',
      connectedProjects,
    };
  }
}

export interface RegisterDesignSystemInput {
  exclusive?: boolean;
  rootPath: string;
  systemId?: string;
  name?: string;
  remote?: string;
}

export interface UpdateDesignSystemInput {
  systemId: string;
  rootPath?: string;
  name?: string;
  remote?: string | null;
}

/** Local machine-scoped catalog of shared design systems (`design-systems.json`). */
export class DesignSystemsRegistry {
  private systems: DesignSystemRegistryEntry[] = [];
  private queue: Promise<void> = Promise.resolve();
  private readonly filename: string;

  constructor(private readonly stateDir: string) {
    this.filename = path.join(stateDir, 'design-systems.json');
  }

  async load(): Promise<void> {
    try {
      const parsed = designSystemsRegistrySchema.parse(JSON.parse(await readFile(this.filename, 'utf8')));
      this.systems = parsed.systems;
    } catch (error) {
      if (!isMissing(error)) {
        throw new DesignError('invalid_input', 'Design systems registry is corrupt; restore design-systems.json from backup');
      }
    }
  }

  list(): DesignSystemRegistryEntry[] {
    return structuredClone(this.systems);
  }

  find(systemId: string): DesignSystemRegistryEntry | undefined {
    const found = this.systems.find((item) => item.systemId === systemId);
    return found ? structuredClone(found) : undefined;
  }

  get(systemId: string): DesignSystemRegistryEntry {
    const found = this.find(systemId);
    if (!found) {
      throw new DesignError('missing_design_system', `Design system "${systemId}" is not registered on this machine`, { systemId });
    }
    return found;
  }

  async resolveForProject(ref: DesignSystemRef): Promise<ValidatedDesignSystem> {
    const entry = this.find(ref.systemId);
    if (!entry) {
      throw new DesignError('missing_design_system', `Design system "${ref.systemId}" is not registered on this machine`, {
        systemId: ref.systemId,
        ...(ref.repo ? { repo: ref.repo } : {}),
      });
    }
    try {
      return await validateDesignSystemRoot(entry.rootPath, ref.systemId);
    } catch (error) {
      if (error instanceof DesignError && ['symlink_escape', 'forbidden_path', 'path_outside_root'].includes(error.code)) {
        throw error;
      }
      throw new DesignError('missing_design_system', `Design system "${ref.systemId}" is unavailable at its registered path`, {
        systemId: ref.systemId,
        ...(ref.repo ? { repo: ref.repo } : {}),
        ...(entry.remote && !ref.repo ? { repo: entry.remote } : {}),
        reason: error instanceof Error ? error.message : 'unavailable',
      });
    }
  }

  async register(input: RegisterDesignSystemInput): Promise<DesignSystemRegistryEntry> {
    const validated = await validateDesignSystemRoot(input.rootPath, input.systemId, { registering: true });
    const git = await inspectGitRepository(validated.rootPath);
    const remote = input.remote ?? git.remote;
    const entry: DesignSystemRegistryEntry = {
      systemId: validated.system.id,
      name: input.name?.trim() || validated.system.name,
      rootPath: validated.rootPath,
      ...(git.gitRoot ? { gitRoot: git.gitRoot } : {}),
      ...(remote ? { remote } : {}),
      lastOpenedAt: new Date().toISOString(),
    };
    return this.persist((current) => {
      const next = structuredClone(current);
      const index = next.findIndex((item) => item.systemId === entry.systemId);
      if (index !== -1 && input.exclusive) throw new DesignError('source_conflict', 'Design system ID already exists');
      if (index === -1) next.push(entry);
      else next[index] = entry;
      return { next, result: entry };
    });
  }

  async update(input: UpdateDesignSystemInput): Promise<DesignSystemRegistryEntry> {
    const existing = this.get(input.systemId);
    let rootPath = existing.rootPath;
    let gitRoot = existing.gitRoot;
    let remote = existing.remote;
    if (input.rootPath !== undefined) {
      const validated = await validateDesignSystemRoot(input.rootPath, input.systemId, { registering: true });
      const git = await inspectGitRepository(validated.rootPath);
      rootPath = validated.rootPath;
      gitRoot = git.gitRoot;
      if (input.remote === undefined) remote = git.remote ?? remote;
    }
    if (input.remote !== undefined) remote = input.remote ?? undefined;
    const updated: DesignSystemRegistryEntry = {
      systemId: existing.systemId,
      name: input.name?.trim() || existing.name,
      rootPath,
      ...(gitRoot ? { gitRoot } : {}),
      ...(remote ? { remote } : {}),
      lastOpenedAt: new Date().toISOString(),
    };
    return this.persist((current) => {
      const next = structuredClone(current);
      const index = next.findIndex((item) => item.systemId === updated.systemId);
      if (index === -1) throw new DesignError('missing_design_system', `Design system "${updated.systemId}" is not registered`, { systemId: updated.systemId });
      next[index] = updated;
      return { next, result: updated };
    });
  }

  async touch(systemId: string): Promise<void> {
    if (!this.find(systemId)) return;
    await this.persist((current) => {
      const next = structuredClone(current);
      const index = next.findIndex((item) => item.systemId === systemId);
      const target = index === -1 ? undefined : next[index];
      if (target) target.lastOpenedAt = new Date().toISOString();
      return { next, result: undefined };
    });
  }

  async remove(systemId: string): Promise<boolean> {
    return this.persist((current) => {
      const next = current.filter((item) => item.systemId !== systemId);
      return { next, result: next.length !== current.length };
    });
  }

  private async persist<T>(mutate: (current: DesignSystemRegistryEntry[]) => { next: DesignSystemRegistryEntry[]; result: T }): Promise<T> {
    const write = this.queue.then(async (): Promise<T> => {
      const { next, result } = mutate(this.systems);
      designSystemsRegistrySchema.parse({ schemaVersion: 1, systems: next });
      await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
      const temporary = path.join(this.stateDir, `design-systems-${randomUUID()}.tmp`);
      await writeFile(temporary, jsonText({ schemaVersion: 1, systems: next }), { flag: 'wx', mode: 0o600 });
      await replaceFile(temporary, this.filename);
      this.systems = next;
      return structuredClone(result);
    });
    this.queue = write.then(() => undefined, () => undefined);
    return write;
  }
}
