import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import { designLockSchema, manifestSchema } from '../contracts/project.js';
import type { ApplyChangesInput, ApplyChangesResult, DesignSystemCatalogItem, FileContent, Manifest, RegistryEntry } from '../contracts/project.js';
import { validateBrowserConfiguration, type SystemBrowserMode } from '../system/browser-config.js';
import type { CreateSkeletonOptions } from './demo.js';
import { computeDesignSystemPin, describeDesignSystem, validateDesignSystemRoot, type DesignSystemsRegistry, type RegisterDesignSystemInput,
  type UpdateDesignSystemInput, type ValidatedDesignSystem } from './design-systems.js';
import type { FileCache } from './file-cache.js';
import { parseDescriptor } from './format.js';
import { cloneRepository } from './git.js';
import { hashBytes, jsonText } from './paths.js';
import { sourceReceiptContext } from './source-receipt-context.js';
import { serializeSourceWrite } from './transactions.js';

export class WorkspaceSystems {
  constructor(private readonly ports: {
    closed(): boolean;
    listCopies(): RegistryEntry[];
    readManifest(id: string): Promise<Manifest>;
    readFile(id: string, path: string): Promise<FileContent>;
    applyFiles(input: ApplyChangesInput): Promise<ApplyChangesResult>;
    restartWatchers(id: string): Promise<void>;
    syncWatcher(id: string, revision: string): Promise<void>;
    removeRecent(id: string): Promise<void>;
    registry: DesignSystemsRegistry;
    fileCache: FileCache;
    catalogReadLimiter<T>(task: () => Promise<T>): Promise<T>;
  }) {}

  async listDesignSystems(mode: SystemBrowserMode = 'local'): Promise<DesignSystemCatalogItem[]> {
    if (this.ports.closed()) throw new DesignError('service_unavailable', 'The local design service has stopped');
    const connected = new Map<string, { workingCopyId: string; projectId: string; name: string }[]>();
    const entries = this.ports.listCopies();
    const manifests = await Promise.all(entries.map((entry) => this.ports.catalogReadLimiter(async () => {
      try {
        return { entry, manifest: await this.ports.readManifest(entry.workingCopyId) };
      } catch {
        /* Unavailable or unreadable project directories do not block listing design systems. */
        return undefined;
      }
    })));
    for (const item of manifests) {
      const systemId = item?.manifest.designSystemRef?.systemId;
      if (!item || !systemId) continue;
      const list = connected.get(systemId) ?? [];
      list.push({ workingCopyId: item.entry.workingCopyId, projectId: item.entry.projectId, name: item.manifest.name });
      connected.set(systemId, list);
    }
    return Promise.all(this.ports.registry.list().map(entry => this.ports.catalogReadLimiter(() =>
      describeDesignSystem(entry, connected.get(entry.systemId) ?? [], { cache: this.ports.fileCache, mode }))));
  }
  async designSystemAvailable(systemId: string, mode: SystemBrowserMode): Promise<boolean> {
    const entry = this.ports.registry.find(systemId);
    if (!entry) return false;
    const item = await this.ports.catalogReadLimiter(() => describeDesignSystem(entry, [], { cache: this.ports.fileCache, mode }));
    return item.available;
  }

  async registerDesignSystem(input: RegisterDesignSystemInput): Promise<DesignSystemCatalogItem> {
    if (this.ports.closed()) throw new DesignError('service_unavailable', 'The local design service has stopped');
    const entry = await this.ports.registry.register(input);
    await this.ports.restartWatchers(entry.systemId);
    const items = await this.listDesignSystems();
    return items.find((item) => item.systemId === entry.systemId) ?? describeDesignSystem(entry, [], { cache: this.ports.fileCache });
  }
  async cloneDesignSystem(
    input: { repository: string; destination: string; branch?: string; designSubdir?: string; systemId?: string; name?: string },
    registerRoot: (register: () => Promise<DesignSystemCatalogItem>) => Promise<DesignSystemCatalogItem> = register => register(),
  ): Promise<DesignSystemCatalogItem> {
    if (this.ports.closed()) throw new DesignError('service_unavailable', 'The local design service has stopped');
    return serializeSourceWrite('clone:' + path.resolve(input.destination), async () => {
      const rootPath = await cloneRepository(input);
      return registerRoot(() => this.registerDesignSystem({
        rootPath, systemId: input.systemId, name: input.name, remote: input.repository,
      }));
    });
  }
  async updateDesignSystem(input: UpdateDesignSystemInput): Promise<DesignSystemCatalogItem> {
    if (this.ports.closed()) throw new DesignError('service_unavailable', 'The local design service has stopped');
    const entry = await this.ports.registry.update(input);
    await this.ports.restartWatchers(entry.systemId);
    const items = await this.listDesignSystems();
    return items.find((item) => item.systemId === entry.systemId) ?? describeDesignSystem(entry, [], { cache: this.ports.fileCache });
  }
  async removeDesignSystem(systemId: string, expected?: Parameters<DesignSystemsRegistry['remove']>[1]): Promise<{ removed: boolean; systemId: string }> {
    if (this.ports.closed()) throw new DesignError('service_unavailable', 'The local design service has stopped');
    const removed = await this.ports.registry.remove(systemId, expected);
    if (expected && !removed) return { removed, systemId };
    await this.ports.removeRecent(systemId);
    await this.ports.restartWatchers(systemId);
    return { removed, systemId };
  }
  async resolveRegisteredDesignSystem(systemId: string, touch = true): Promise<ValidatedDesignSystem> {
    if (this.ports.closed()) throw new DesignError('service_unavailable', 'The local design service has stopped');
    const entry = this.ports.registry.get(systemId);
    const validated = await validateDesignSystemRoot(entry.rootPath, entry.systemId, { cache: this.ports.fileCache });
    if (touch) await this.ports.registry.touch(entry.systemId);
    return validated;
  }
  async resolveBrowsableDesignSystem(systemId: string, mode: SystemBrowserMode = 'local'): Promise<ValidatedDesignSystem> {
    const validated = await this.resolveRegisteredDesignSystem(systemId, false);
    await validateBrowserConfiguration(validated.rootPath, validated.system, { cache: this.ports.fileCache, mode });
    return validated;
  }
  designSystemRegistration(systemId: string) {
    const entry = this.ports.registry.find(systemId);
    return entry && { rootPath: entry.rootPath, owner: entry.registrationOwner,
      identity: hashBytes(JSON.stringify([entry.rootPath, entry.registrationId])) };
  }
  designSystemRegistrationOwner(systemId: string) { return this.ports.registry.find(systemId)?.registrationOwner; }

  designSystemRoot(systemId: string): string { return this.ports.registry.get(systemId).rootPath; }
  touchRegisteredDesignSystem(systemId: string): Promise<void> { return this.ports.registry.touch(systemId); }
  async setProjectDesignSystem(input: { workingCopyId: string; expectedRevision: string; designSystemId: string | null }): Promise<ApplyChangesResult> {
    const manifestFile = await this.ports.readFile(input.workingCopyId, 'design.manifest.json');
    const lockFile = await this.ports.readFile(input.workingCopyId, 'design.lock.json');
    const manifest = parseDescriptor(JSON.parse(manifestFile.content) as unknown, 'design.manifest.json', manifestSchema);
    const lock = parseDescriptor(JSON.parse(lockFile.content) as unknown, 'design.lock.json', designLockSchema);
    const nextManifest = { ...manifest };
    const nextLock = { ...lock };
    if (input.designSystemId === null) {
      delete nextManifest.designSystemRef;
      delete nextLock.designSystem;
    } else {
      const dsEntry = this.ports.registry.get(input.designSystemId);
      const validated = await validateDesignSystemRoot(dsEntry.rootPath, dsEntry.systemId, { cache: this.ports.fileCache });
      const pin = await computeDesignSystemPin(validated.rootPath, validated.system.id);
      nextManifest.designSystemRef = { systemId: validated.system.id, ...(dsEntry.remote ? { repo: dsEntry.remote } : {}) };
      if (pin) nextLock.designSystem = pin;
      else delete nextLock.designSystem;
    }
    const result = await this.ports.applyFiles({
      workingCopyId: input.workingCopyId,
      operationId: sourceReceiptContext()?.operationId ?? `set-ds-${randomUUID()}`,
      expectedRevision: input.expectedRevision,
      changeScope: { kind: 'project' },
      changes: [
        { path: 'design.manifest.json', expectedHash: manifestFile.hash, content: jsonText(nextManifest) },
        { path: 'design.lock.json', expectedHash: lockFile.hash, content: jsonText(nextLock) },
      ],
    });
    await this.ports.syncWatcher(input.workingCopyId, result.contentRevision);
    return result;
  }
  async skeletonOptions(systemId?: string): Promise<CreateSkeletonOptions | undefined> {
    if (!systemId) return undefined;
    const dsEntry = this.ports.registry.get(systemId);
    const validated = await validateDesignSystemRoot(dsEntry.rootPath, dsEntry.systemId, { cache: this.ports.fileCache });
    const pin = await computeDesignSystemPin(validated.rootPath, validated.system.id);
    return { designSystemRef: { systemId: validated.system.id, ...(dsEntry.remote ? { repo: dsEntry.remote } : {}) }, ...(pin ? { designSystemPin: pin } : {}) };
  }
}
