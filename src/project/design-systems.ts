import { requireSystemReservation, withSystemReservation } from './design-system-reservations.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DesignError, idSchema } from '../contracts/common.js';
import type { DesignSystemCatalogItem, DesignSystemRef, ExternalDesignSystemPin } from '../contracts/project.js';
import { systemSchema, type System } from '../contracts/system.js';
import { canonicalTreeSha256, designSystemTreeMembers } from '../publication/digests.js';
import type { FileCache } from './file-cache.js';
import { parseDescriptor } from './format.js';
import { inspectGitRepository } from './git.js';
import { isMissing, jsonText, readProjectFile, replaceFile, validateCanonicalDirectory } from './paths.js';
import { rebaseManagedRegistryEntry } from './managed-registry-paths.js';
import { SYSTEM_BROWSER_JSON_BYTES, validateBrowserConfiguration, type SystemBrowserMode } from '../system/browser-config.js';

const designSystemDescriptorKey = {};

export { DEFAULT_DESIGN_HOME as DEFAULT_DESIGN_STATE_DIR } from './design-workspace.js';

const designSystemEntrySchema = z.strictObject({
  systemId: idSchema,
  name: z.string().min(1),
  rootPath: z.string().min(1),
  gitRoot: z.string().optional(),
  remote: z.string().min(1).optional(),
  lastOpenedAt: z.string(),
  registrationOwner: z.uuid().optional(),
  registrationId: z.uuid().optional(),
});

type StoredDesignSystem = z.infer<typeof designSystemEntrySchema>;

const designSystemsRegistrySchema = z.strictObject({
  schemaVersion: z.literal(1),
  systems: z.array(designSystemEntrySchema),
});

export interface ValidatedDesignSystem {
  rootPath: string;
  system: System;
}

/** Reads a design-system descriptor at its canonical path. Explicit registration can normalize a new path. */
export async function validateDesignSystemRoot(rootPath: string, expectedSystemId?: string, { registering = false, cache }: { registering?: boolean; cache?: FileCache } = {}): Promise<ValidatedDesignSystem> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await validateCanonicalDirectory(rootPath, { requireCanonical: !registering });
  } catch (error) {
    if (isMissing(error)) throw new DesignError('missing_reference', 'Design system directory does not exist', { rootPath });
    throw error;
  }
  const parseSystem = (rawBytes: Buffer): System => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString('utf8'));
    } catch {
      throw new DesignError('invalid_input', 'Design system system.json is invalid JSON', { path: 'system.json' });
    }
    return parseDescriptor(parsed, 'system.json', systemSchema);
  };
  let system: System;
  try {
    system = await readProjectFile(canonicalRoot, 'system.json', {
      requireCanonicalRoot: true, maxBytes: SYSTEM_BROWSER_JSON_BYTES, memo: cache && { cache, key: designSystemDescriptorKey },
    }, parseSystem);
  } catch (error) {
    if (isMissing(error)) throw new DesignError('missing_reference', 'Design system is missing system.json', { path: 'system.json' });
    throw error;
  }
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
  registered: StoredDesignSystem,
  connectedProjects: { workingCopyId: string; projectId: string; name: string }[],
  { cache, mode = 'local' }: { cache?: FileCache; mode?: SystemBrowserMode } = {},
): Promise<DesignSystemCatalogItem> {
  const { registrationOwner: _owner, registrationId: _id, ...entry } = registered;
  try {
    const validated = await validateDesignSystemRoot(entry.rootPath, entry.systemId, { cache });
    await validateBrowserConfiguration(validated.rootPath, validated.system, { cache, mode });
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
  reservationOwner?: string;
  rootPath: string;
  systemId?: string;
  name?: string;
  remote?: string;
}

export type UpdateDesignSystemInput = {
  systemId: string;
  rootPath?: string;
  name?: string;
  expectedName?: string;
} & ({ remote?: string | null; expectedRemote?: never } | { remote: null; expectedRemote: string });

/** Local machine-scoped catalog of shared design systems (`design-systems.json`). */
export class DesignSystemsRegistry {
  private systems: StoredDesignSystem[] = [];
  private readonly systemsById = new Map<string, StoredDesignSystem>();
  private queue: Promise<void> = Promise.resolve();
  private readonly filename: string;

  constructor(private readonly stateDir: string, private readonly managed = false) {
    this.filename = path.join(stateDir, 'design-systems.json');
  }

  async load(): Promise<void> {
    try {
      const parsed = designSystemsRegistrySchema.parse(JSON.parse(await readFile(this.filename, 'utf8')));
      this.setSystems(this.managed ? parsed.systems.map(entry => rebaseManagedRegistryEntry(entry, this.stateDir, 'systems')) : parsed.systems);
    } catch (error) {
      if (!isMissing(error)) {
        throw new DesignError('invalid_input', 'Design systems registry is corrupt; restore design-systems.json from backup');
      }
    }
  }

  list(): StoredDesignSystem[] {
    return structuredClone(this.systems);
  }

  find(systemId: string): StoredDesignSystem | undefined {
    const found = this.systemsById.get(systemId);
    return found ? structuredClone(found) : undefined;
  }

  get(systemId: string): StoredDesignSystem {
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

  async register(input: RegisterDesignSystemInput): Promise<StoredDesignSystem> {
    const validated = await validateDesignSystemRoot(input.rootPath, input.systemId, { registering: true });
    const git = await inspectGitRepository(validated.rootPath);
    const remote = input.remote ?? git.remote;
    const entry: StoredDesignSystem = {
      systemId: validated.system.id,
      name: input.name?.trim() || validated.system.name,
      rootPath: validated.rootPath,
      ...(git.gitRoot ? { gitRoot: git.gitRoot } : {}),
      ...(remote ? { remote } : {}),
      registrationOwner: input.reservationOwner,
      registrationId: randomUUID(),
      lastOpenedAt: new Date().toISOString(),
    };
    return withSystemReservation(this.stateDir, entry.systemId, async () => {
      if (input.reservationOwner) await requireSystemReservation(this.stateDir, entry.systemId, input.reservationOwner);
      return this.persist((current) => {
        const next = structuredClone(current);
        const index = next.findIndex((item) => item.systemId === entry.systemId);
        if (index !== -1 && input.exclusive) throw new DesignError('source_conflict', 'Design system ID already exists');
        if (index === -1) next.push(entry);
        else next[index] = entry;
        return { next, result: entry };
      });
    }, input.reservationOwner);
  }

  async update(input: UpdateDesignSystemInput): Promise<StoredDesignSystem> {
    if (input.expectedRemote !== undefined) return this.clearRemote(input.systemId, input.expectedRemote);
    const { systemId } = input;
    this.get(systemId);
    const root = input.rootPath === undefined ? undefined : await validateDesignSystemRoot(input.rootPath, systemId, { registering: true });
    const git = root && await inspectGitRepository(root.rootPath);
    const write = () => this.persist((current) => {
      const index = current.findIndex((item) => item.systemId === systemId);
      const latest = current[index];
      if (!latest) throw new DesignError('missing_design_system', `Design system "${systemId}" is not registered`, { systemId });
      if (input.expectedName !== undefined && latest.name !== input.expectedName) {
        throw new DesignError('source_conflict', 'The design system name has changed', { systemId });
      }
      const gitRoot = root ? git?.gitRoot : latest.gitRoot;
      const remote = input.remote === undefined ? git?.remote ?? latest.remote : input.remote;
      const rootChanged = root !== undefined && root.rootPath !== latest.rootPath;
      const updated: StoredDesignSystem = {
        systemId, name: input.name?.trim() || latest.name, rootPath: root?.rootPath ?? latest.rootPath,
        ...(gitRoot ? { gitRoot } : {}),
        ...(remote ? { remote } : {}),
        registrationOwner: rootChanged ? undefined : latest.registrationOwner,
        registrationId: rootChanged ? randomUUID() : latest.registrationId,
        lastOpenedAt: new Date().toISOString(),
      };
      const next = [...current];
      next[index] = updated;
      return { next, result: updated };
    });
    return root ? withSystemReservation(this.stateDir, systemId, write) : write();
  }

  private clearRemote(systemId: string, expectedRemote: string) {
    return this.persist(current => {
      const index = current.findIndex(item => item.systemId === systemId);
      const entry = current[index];
      if (!entry) throw new DesignError('missing_design_system', 'Design system is no longer registered', { systemId });
      if (entry.remote !== expectedRemote) return { next: current, result: entry };
      const { remote: _remote, ...updated } = entry;
      const next = [...current];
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

  async remove(systemId: string, expected?: Pick<StoredDesignSystem, 'rootPath' | 'registrationOwner'>): Promise<boolean> {
    return this.persist((current) => {
      const entry = current.find(item => item.systemId === systemId);
      if (!entry || expected && (entry.rootPath !== expected.rootPath || entry.registrationOwner !== expected.registrationOwner)) {
        return { next: current, result: false };
      }
      const next = current.filter((item) => item.systemId !== systemId);
      return { next, result: next.length !== current.length };
    });
  }

  private setSystems(systems: StoredDesignSystem[]): void {
    this.systems = systems;
    this.systemsById.clear();
    for (const entry of systems) {
      if (!this.systemsById.has(entry.systemId)) this.systemsById.set(entry.systemId, entry);
    }
  }

  private async persist<T>(mutate: (current: StoredDesignSystem[]) => { next: StoredDesignSystem[]; result: T }): Promise<T> {
    const write = this.queue.then(async (): Promise<T> => {
      const { next, result } = mutate(this.systems);
      if (next === this.systems) return structuredClone(result);
      designSystemsRegistrySchema.parse({ schemaVersion: 1, systems: next });
      await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
      const temporary = path.join(this.stateDir, `design-systems-${randomUUID()}.tmp`);
      await writeFile(temporary, jsonText({ schemaVersion: 1, systems: next }), { flag: 'wx', mode: 0o600, flush: true });
      await replaceFile(temporary, this.filename);
      this.setSystems(next);
      return structuredClone(result);
    });
    this.queue = write.then(() => undefined, () => undefined);
    return write;
  }
}
