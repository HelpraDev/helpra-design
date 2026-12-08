import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { hashBytes, isMissing } from '../../../project/paths.js';
import { assertStagedSystem, discardStagedSystem, publishStagedSystem, stageSystemSeed, systemRootIdentity, systemSeedDestination, type SystemSeedStage } from '../system-create-staging.js';
import { holdSystemReservation, releaseSystemReservation, requireSystemReservation, reservedSystem, withSystemReservation } from '../../../project/design-system-reservations.js';
import { gitSourceSchema, type GitSeedResolution } from '../../../contracts/external-integrations.js';
import { ensurePrivateDirectory, readPrivateFile, syncDirectory, writePrivateFile } from '../private-storage.js';
import { integrationConflict, publicationPending } from '../integrations/protocol.js';
import { isAbandonedSeed, resolveSeedDecision, resumeSeedPublication, saveSeedObjects } from './seed-publication.js';
import { checkSeedProfile, pinSeed } from './seed-reservation.js';
import { seedProfileSchema } from './seed-reservation-schema.js';
import type { RemoteRef } from './remote-ref.js';
import { DesignError } from '../../../contracts/design-error.js';
import { gitUiLibraryDescriptorConflict } from '../../../contracts/system-ui-library.js';
import { validateDesignSystemRoot } from '../../../project/design-systems.js';
import { withDesignSystemLock } from '../../../project/design-system-transaction.js';
import type { PreparedLibrary, SystemUiLibraries, UiSeedPlan } from './ui-library.js';

import type { GitRequestAccess } from '../integrations/profiles-http.js';
import { createSchema, recordSchema, receiptLimit, type Abandon, type Create, type Selection, type UiSeedRecord } from './ui-seed-record.js';

export class UiSeedJournal {
  private readonly directory: string;

  constructor(private readonly libraries: SystemUiLibraries) {
    this.directory = path.join(libraries.workspace.stateDir, 'git-ui-publications');
  }

  private filename(systemId: string) {
    return path.join(this.directory, hashBytes(systemId).slice(7) + '.json');
  }

  async prepare(systemId: string, version: number, plan: UiSeedPlan, prepared: PreparedLibrary, remote: RemoteRef, actorId?: string): Promise<void> {
    await ensurePrivateDirectory(this.directory);
    const filename = this.filename(systemId);
    if (await readPrivateFile(filename, receiptLimit)) throw publicationPending();
    const targetRoot = this.libraries.workspace.designSystemRoot(systemId);
    const record = recordSchema.parse({ ...plan, systemId, version, reference: prepared.reference, phase: 'prepared', targetRoot,
      targetIdentity: targetRoot ? await systemRootIdentity(targetRoot) : undefined,
      binding: prepared.binding, profileVersion: prepared.profileVersion, actorId });
    const encoded = this.encode(record);
    await saveSeedObjects(filename + '.pack', remote, plan.oid, plan.expectedOid);
    await writePrivateFile(filename, encoded);
    try { await this.pin(record); }
    catch (error) { await this.removeReceipt(systemId); throw error; }
  }

  private pin(record: UiSeedRecord) {
    if (!record.profile || record.profile.id !== record.source.profileId ||
      record.profileVersion !== undefined && record.profileVersion !== record.profile.version) throw publicationPending();
    return pinSeed(this.libraries.store, { key: 'ui:' + record.systemId, profiles: [record.profile],
      destination: record.source, oid: record.oid, sameRepo: record.reference.kind === 'in_same_repo' });
  }

  async started(systemId: string): Promise<void> {
    const record = await this.record(systemId);
    if (record?.phase !== 'prepared') throw publicationPending();
    await writePrivateFile(this.filename(systemId), this.encode({ ...record, phase: 'push_started' }));
  }

  private async fingerprint(input: Create, selection: Selection, actorId?: string) {
    const normalized = createSchema.parse(input);
    const root = input.rootPath && await systemSeedDestination(this.libraries.workspace, input, Boolean(actorId));
    const { profileId, repositoryId, repositoryPath, branch, subdir, expectedRemoteOid, initializeIfEmpty } = selection;
    return hashBytes(JSON.stringify([{ ...normalized, rootPath: root }, [profileId, repositoryId, repositoryPath, branch,
      subdir ?? '', expectedRemoteOid, initializeIfEmpty === true], actorId]));
  }

  async matchesCreation(input: Create, selection: Selection, actorId?: string, requestId?: string) {
    const complete = await this.record(input.slug, true);
    const record = complete ?? await this.record(input.slug);
    if (!record) return false;
    const original = record.source;
    const known = record.creation?.fingerprint ?? (record.creation && await this.fingerprint(record.creation.input, {
      ...original, mode: 'git_ui_package', initializeIfEmpty: true, expectedRemoteOid: record.expectedOid,
    }, record.actorId));
    if (!known || record.actorId !== actorId || record.creation?.requestId !== requestId || known !== await this.fingerprint(input, selection, actorId)) {
      throw new DesignError('operation_conflict', 'This design system ID already has a different publication request.');
    }
    if (complete) await this.assertCompletedRoot(complete);
    return true;
  }

  private async assertCompletedRoot(record: UiSeedRecord) {
    const { workspace, store } = this.libraries;
    const expected = record.completedRoot ?? (record.creation?.staged && {
      root: record.creation.staged.destination, identity: record.creation.staged.identity, registrationOwner: undefined,
    });
    const current = (await workspace.listDesignSystems()).find(entry => entry.systemId === record.systemId);
    const managed = record.actorId && await store.access({ action: 'readSystem', systemId: record.systemId });
    if (!record.completed || !expected || !current?.available || current.rootPath !== expected.root ||
      await systemRootIdentity(current.rootPath) !== expected.identity ||
      record.completedRoot && workspace.designSystemRegistrationOwner(record.systemId) !== expected.registrationOwner ||
      record.actorId && (!managed || managed.archiveId || managed.createdByUserId !== record.actorId)) {
      throw new DesignError('operation_conflict', 'The original design system registration changed after publication.');
    }
  }

  async prepareCreation(input: Create, selection: Selection, plan: UiSeedPlan, prepared: PreparedLibrary, remote: RemoteRef, actorId?: string, requestId?: string) {
    return this.stageCreation(input, selection, plan, prepared, actorId, requestId,
      () => saveSeedObjects(this.filename(input.slug) + '.pack', remote, plan.oid, plan.expectedOid));
  }

  async prepareReadyCreation(input: Create, selection: Selection, prepared: PreparedLibrary, actorId?: string, requestId?: string) {
    const { binding, oid, profileVersion } = prepared;
    if (!binding || !oid || profileVersion === undefined) throw integrationConflict();
    const profile = await this.libraries.integrations.profile(binding.profileId, profileVersion);
    return this.stageCreation(input, selection, { source: gitSourceSchema.strip().parse(binding), oid, expectedOid: oid,
      profile: seedProfileSchema.parse(profile) }, prepared, actorId, requestId);
  }

  private async stageCreation(input: Create, selection: Selection, plan: UiSeedPlan, prepared: PreparedLibrary,
    actorId?: string, requestId?: string, savePack?: () => Promise<void>) {
    const { store, workspace } = this.libraries;
    const systemId = input.slug;
    const owner = randomUUID();
    const destination = await systemSeedDestination(workspace, input, Boolean(actorId));
    const { reference, binding, profileVersion } = prepared;
    if (!reference) throw publicationPending();
    const creation = { input, owner, requestId, fingerprint: await this.fingerprint(input, selection, actorId) };
    const record = { ...plan, binding, profileVersion, systemId, version: 0, reference, actorId };
    await withSystemReservation(workspace.workspaceRoot, systemId, async () => {
      if ((await workspace.listDesignSystems()).some(item => item.systemId === systemId)) throw reservedSystem();
      await ensurePrivateDirectory(this.directory);
      if (await this.record(systemId)) throw publicationPending();
      try {
        const staged = await stageSystemSeed(destination, input, Boolean(actorId), reference, {
          owner, beforeWrite: location => this.save({ ...record, phase: 'staging', creation: { ...creation, location } }),
        });
        if (!await store.integration({ action: 'reserveSystem', systemId, owner, destination: hashBytes(destination) })) throw reservedSystem();
        await holdSystemReservation(workspace.workspaceRoot, systemId, owner);
        await savePack?.();
        await this.pin(record);
        await this.save({ ...record, phase: savePack ? 'prepared' : 'ready', creation: { ...creation, staged } });
      } catch (error) {
        await this.clear(systemId);
        throw error;
      }
    }, owner);
  }

  private save(record: UiSeedRecord): Promise<void> {
    return writePrivateFile(this.filename(record.systemId), this.encode(recordSchema.parse(record)));
  }

  private encode(record: UiSeedRecord) {
    const text = JSON.stringify(record);
    if (Buffer.byteLength(text) > receiptLimit) throw new DesignError('resource_limit', 'The UI publication receipt exceeds its size limit.');
    return text;
  }

  private async record(systemId: string, completed = false) {
    const text = await readPrivateFile(this.filename(systemId) + (completed ? '.done' : ''), receiptLimit).catch(error => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    return text ? recordSchema.parse(JSON.parse(text)) : undefined;
  }

  private async removeReceipt(systemId: string) {
    await rm(this.filename(systemId) + '.pack', { force: true });
    await rm(this.filename(systemId), { force: true });
    await syncDirectory(this.directory);
  }

  private abandonmentFile({ systemId, oid, expectedHead, leavePublishedSeed }: Abandon) {
    return this.filename(systemId) + '.' + hashBytes(JSON.stringify([oid, expectedHead, leavePublishedSeed === true])).slice(7) + '.abandoned';
  }

  async reject(systemId: string) {
    const record = await this.record(systemId);
    if (record) await this.abandon(record);
  }

  private async abandon(record: UiSeedRecord, decision?: Abandon) {
    await this.save({ ...record, phase: 'abandoning',
      abandonment: decision && { expectedHead: decision.expectedHead, leavePublishedSeed: decision.leavePublishedSeed } });
    await this.clear(record.systemId);
  }

  async clear(systemId: string, completed = false): Promise<void> {
    const record = await this.record(systemId);
    if (!record) return;
    if (record.phase === 'abandoning' && record.abandonment) {
      await writePrivateFile(this.abandonmentFile({ action: 'abandon', target: 'ui', systemId, oid: record.oid,
        ...record.abandonment }), 'abandoned');
    }
    if (completed && record.creation) {
      const workspace = this.libraries.workspace;
      const root = workspace.designSystemRoot(systemId);
      const completedRoot = { root, identity: await systemRootIdentity(root), registrationOwner: workspace.designSystemRegistrationOwner(systemId) };
      await writePrivateFile(this.filename(systemId) + '.done', this.encode({ ...record, completed: true, completedRoot }));
    }
    if (record.creation) {
      const { owner, staged, location } = record.creation;
      if (location && (path.dirname(location.staging) !== path.dirname(location.destination) ||
        !path.basename(location.staging).startsWith('.design-system-' + owner + '-'))) throw publicationPending();
      const owned = staged ?? location;
      if (owned) await discardStagedSystem(owned);
      await releaseSystemReservation(this.libraries.workspace.workspaceRoot, systemId, owner,
        () => this.libraries.store.integration({ action: 'releaseSystem', systemId, owner }));
    }
    await this.libraries.store.integration({ action: 'unpinSeed', key: 'ui:' + systemId });
    await this.removeReceipt(systemId);
  }

  async drop(systemId: string) {
    await this.clear(systemId);
    if (await this.record(systemId, true)) {
      await rm(this.filename(systemId) + '.done', { force: true });
      await syncDirectory(this.directory);
    }
  }

  private async migrateProfile(record: UiSeedRecord) {
    const { store, integrations } = this.libraries;
    const pin = await store.integration({ action: 'readSeedPin', key: 'ui:' + record.systemId });
    const sameRepo = record.reference.kind === 'in_same_repo';
    const saved = pin?.profiles[0];
    if (pin && (pin.oid !== record.oid || pin.sameRepo !== sameRepo || !isDeepStrictEqual(pin.destination, record.source) ||
      pin.profiles.length !== 1 || saved?.id !== record.source.profileId || saved.version !== record.profileVersion)) throw publicationPending();
    const profile = saved ? await checkSeedProfile(integrations, saved) : await integrations.profile(record.source.profileId, record.profileVersion);
    const migrated = { ...record, profile: saved ?? seedProfileSchema.parse(profile), phase: 'push_started' as const };
    await this.pin(migrated);
    await writePrivateFile(this.filename(record.systemId), this.encode(migrated));
    return migrated;
  }

  async recover(systemId: string, authorizeProfile?: (profileId: string) => Promise<void>,
    write: GitRequestAccess['write'] = task => task(), decision?: GitSeedResolution): Promise<void> {
    const pending = await this.record(systemId);
    if (decision && (!pending || decision.oid !== pending.oid)) {
      if (decision.action === 'abandon' && await readPrivateFile(this.abandonmentFile(decision), 16) === 'abandoned') return;
      throw publicationPending();
    }
    if (!pending) return;
    if (pending.phase === 'staging') {
      if (decision) throw publicationPending();
      return write(() => this.clear(systemId));
    }
    if (pending.phase === 'abandoning') {
      if (decision && (decision.action !== 'abandon' || !pending.abandonment ||
        decision.expectedHead !== pending.abandonment.expectedHead ||
        decision.leavePublishedSeed !== pending.abandonment.leavePublishedSeed)) throw publicationPending();
      return write(() => this.clear(systemId));
    }
    if (pending.phase === 'ready') return write(() => this.finishReadyCreation(pending, authorizeProfile, decision));
    const libs = this.libraries;
    await authorizeProfile?.(pending.source.profileId);
    const record = pending.profile || pending.profileVersion === undefined ? pending : await this.migrateProfile(pending);
    const existing = (await libs.workspace.listDesignSystems()).find(item => item.systemId === systemId);
    const creation = record.creation;
    if (decision?.action !== 'abandon') {
      if (creation) {
        const destination = await systemSeedDestination(libs.workspace, creation.input, Boolean(record.actorId));
        if (creation.staged) {
          if (creation.staged.destination !== destination || existing && (!existing.available ||
            existing.rootPath !== destination || await systemRootIdentity(existing.rootPath) !== creation.staged.identity)) throw publicationPending();
        } else {
          const managed = record.actorId && await libs.store.access({ action: 'readSystem', systemId });
          if (!existing?.available || existing.rootPath !== destination || record.actorId &&
            (!managed || managed.createdByUserId !== record.actorId || managed.archiveId)) throw publicationPending();
          await systemRootIdentity(destination);
          await requireSystemReservation(libs.workspace.workspaceRoot, systemId, creation.owner);
          if (!await libs.store.integration({ action: 'checkSystemReservation', systemId, owner: creation.owner,
            destination: hashBytes(destination) })) throw publicationPending();
        }
      } else if (!existing?.available || record.targetRoot && (existing.rootPath !== record.targetRoot ||
        await systemRootIdentity(existing.rootPath) !== record.targetIdentity)) throw publicationPending();
    }
    if (existing && decision?.action !== 'abandon') {
      const current = await libs.read(systemId);
      const actor = creation && record.actorId ? await libs.store.access({ action: 'readSystem', systemId }) : undefined;
      if (creation && actor && (actor.createdByUserId !== record.actorId || actor.archiveId)) throw publicationPending();
      if (current.version !== record.version) {
        if (current.version === record.version + 1 && current.sourceId === record.reference.sourceId &&
            libs.currentAssetOid(systemId) === record.oid) return this.clear(systemId, true);
        throw publicationPending();
      }
    }
    if (creation?.staged && decision?.action !== 'abandon') {
      const { staged, owner } = creation;
      await withSystemReservation(libs.workspace.workspaceRoot, systemId, async () => {
        await assertStagedSystem(staged);
        if (!await libs.store.integration({ action: 'reserveSystem', systemId, owner, destination: hashBytes(staged.destination) })) throw reservedSystem();
        await holdSystemReservation(libs.workspace.workspaceRoot, systemId, owner);
      }, owner);
    }
    const signal = AbortSignal.timeout(30_000);
    const profile = record.profile ? await checkSeedProfile(libs.integrations, record.profile)
      : await libs.integrations.profile(record.source.profileId, record.profileVersion);
    const authorize = async () => {
      if (authorizeProfile) return authorizeProfile(record.source.profileId);
      if (!record.actorId) return;
      const actor = await libs.store.access({ action: 'readUser', userId: record.actorId });
      const target = record.creation ? undefined : await libs.store.access({ action: 'readSystem', systemId });
      if (actor?.user.globalRole !== 'Admin' || !record.creation && (!target || target.archiveId)) {
        throw new DesignError('forbidden', 'Access to the active design system and Git profile is required.');
      }
    };
    try {
      await authorize();
      if (record.profile) await this.pin(record);
      await libs.integrations.verifyReadableDestination(profile, record.source, signal);
      const outcome = await libs.withRepository(record.source, () => libs.remote.useSource(profile, record.source, record.oid, signal, async ref => {
        const ancestor = (head: string) => libs.integrations.isAncestor(profile, record.source, record.oid, head, signal);
        if (decision) {
          const result = await resolveSeedDecision(ref, record.oid, record.expectedOid, ancestor, decision, Boolean(creation && !creation.staged));
          if (result === 'abandoned' && decision.action === 'abandon') {
            await write(async () => { await authorize(); await this.abandon(record, decision); });
          }
          return result;
        }
        const maySend = record.phase === 'prepared' && (!creation || creation.staged) && profile.version === record.profile?.version;
        await resumeSeedPublication(ref, this.filename(systemId) + '.pack', record.oid, record.expectedOid,
          ancestor, maySend ? 'prepared' : 'push_started', () => write(async () => {
            await authorize();
            await this.started(systemId);
          }));
        return 'accepted' as const;
      }));
      if (outcome === 'abandoned') return;
    } catch (error) {
      if (!decision && isAbandonedSeed(error)) await write(() => this.abandon(record));
      throw error;
    }
    await write(async () => {
      await authorize();
      await this.publishCreation(record, Boolean(existing));
      await libs.edit(systemId, record.version, { reference: record.reference, profileVersion: record.binding ? profile.version : undefined,
        oid: record.oid, binding: record.binding, initialized: true, initialCommitOid: record.oid });
      await this.clear(systemId, true);
    });
  }

  private async publishCreation({ systemId, creation, actorId }: UiSeedRecord, registered: boolean, validatePublished?: () => Promise<void>) {
    if (!creation) return;
    const { workspace, store } = this.libraries;
    const { staged, owner } = creation;
    await requireSystemReservation(workspace.workspaceRoot, systemId, owner);
    if (!registered && staged) await publishStagedSystem(workspace, systemId, owner, staged, validatePublished);
    if (!actorId) return;
    const managed = await store.access({ action: 'readSystem', systemId });
    if (managed) {
      if (managed.archiveId || managed.createdByUserId !== actorId) throw publicationPending();
    } else if (!await store.access({ action: 'registerSystem', systemId, userId: actorId, reservationOwner: owner })) {
      throw publicationPending();
    }
  }

  private async finishReadyCreation(record: UiSeedRecord, authorizeProfile?: (id: string) => Promise<void>, decision?: GitSeedResolution) {
    const { creation, systemId, binding, profileVersion } = record;
    const staged = creation?.staged;
    if (!creation || !staged || !binding || profileVersion === undefined) throw publicationPending();
    const libs = this.libraries;
    if (await this.record(systemId, true)) {
      if (decision?.action === 'abandon') throw publicationPending();
      return this.clear(systemId);
    }
    await withSystemReservation(libs.workspace.workspaceRoot, systemId, async () => {
      await this.finishReservedCreation({ ...record, creation: { ...creation, staged }, binding, profileVersion }, authorizeProfile, decision);
    }, creation.owner);
  }

  private async finishReservedCreation(
    record: UiSeedRecord & { creation: { owner: string; staged: SystemSeedStage };
      binding: NonNullable<UiSeedRecord['binding']>; profileVersion: number },
    authorizeProfile?: (id: string) => Promise<void>, decision?: GitSeedResolution,
  ) {
    const libs = this.libraries;
    const { creation: { staged, owner }, systemId, binding, profileVersion } = record;
    await requireSystemReservation(libs.workspace.workspaceRoot, systemId, owner);
    if (!await libs.store.integration({ action: 'checkSystemReservation', systemId, owner,
      destination: hashBytes(staged.destination) })) throw publicationPending();
    const saved = await libs.store.integration({ action: 'readUiBinding', systemId });
    if (decision?.action === 'abandon') {
      if (saved || decision.leavePublishedSeed || decision.expectedHead !== record.expectedOid) throw publicationPending();
      await authorizeProfile?.(record.source.profileId);
      return this.abandon(record, decision);
    }
    const registered = saved && libs.workspace.designSystemRegistration(systemId);
    if (saved) {
      const { systemId: _systemId, version, previousOid, ...savedBinding } = saved;
      if (version !== record.version + 1 || previousOid !== null || !isDeepStrictEqual(savedBinding, binding)) throw publicationPending();
      if (registered && (registered.owner !== owner || registered.rootPath !== staged.destination ||
        await systemRootIdentity(registered.rootPath) !== staged.identity)) throw publicationPending();
    } else {
      if (record.actorId && (await libs.store.access({ action: 'readUser', userId: record.actorId }))?.user.globalRole !== 'Admin') {
        await this.abandon(record);
        throw new DesignError('forbidden', 'The original creator no longer has access to create a Git-backed design system.');
      }
      await authorizeProfile?.(record.source.profileId);
      await assertStagedSystem(staged);
      const installed = await libs.withCache(() => libs.store.integration({ action: 'setUiBinding', systemId, expectedVersion: record.version,
        localPath: null, binding, profileVersion }));
      if (!installed) {
        await this.abandon(record);
        throw integrationConflict();
      }
    }
    const checkDescriptor = async () => {
      if (await systemRootIdentity(staged.destination) !== staged.identity) throw publicationPending();
      const descriptorConflict = () => {
        const { code, message } = gitUiLibraryDescriptorConflict;
        return new DesignError(code, message);
      };
      const { system } = await validateDesignSystemRoot(staged.destination, systemId).catch(error => {
        if (error instanceof DesignError && ['invalid_input', 'missing_reference'].includes(error.code)) throw descriptorConflict();
        throw error;
      });
      const ref = system.uiLibrary;
      if (ref?.kind !== 'git_ui_package' || ref.sourceId !== binding.sourceId || ref.packageName !== binding.packageName ||
        !isDeepStrictEqual(ref, record.reference)) throw descriptorConflict();
    };
    await this.publishCreation(record, Boolean(registered), saved ? checkDescriptor : undefined);
    await withDesignSystemLock(libs.workspace, staged.destination, checkDescriptor);
    await libs.activate(systemId, { reference: record.reference, oid: record.oid, initialized: false });
    await withDesignSystemLock(libs.workspace, staged.destination, async () => {
      await checkDescriptor();
      await this.clear(systemId, true);
    });
  }

  private async *pendingRecords() {
    const entries = await readdir(this.directory).catch(error => {
      if (isMissing(error)) return [];
      throw error;
    });
    for (const entry of entries) {
      if (!/^[a-f0-9]{64}\.json$/u.test(entry)) continue;
      try {
        const text = await readPrivateFile(path.join(this.directory, entry), receiptLimit);
        if (!text) continue;
        const record = recordSchema.parse(JSON.parse(text));
        if (this.filename(record.systemId) !== path.join(this.directory, entry)) throw publicationPending();
        yield record;
      } catch (error) { this.warnPending(error); }
    }
  }

  async pendingPublications() {
    const pending = [];
    for await (const record of this.pendingRecords()) {
      if (record.phase === 'staging') continue;
      pending.push({
        target: 'ui' as const, systemId: record.systemId, oid: record.oid, destination: record.source,
        expectedOid: record.expectedOid, phase: record.phase ?? 'push_started',
        bindingCommitted: record.phase === 'ready'
          ? Boolean(await this.libraries.store.integration({ action: 'readUiBinding', systemId: record.systemId })) : undefined,
      });
    }
    return pending;
  }

  async recoverAll(write: GitRequestAccess['write']): Promise<void> {
    for await (const record of this.pendingRecords()) {
      try {
        const active = (await this.libraries.workspace.listDesignSystems()).some(system => system.systemId === record.systemId && system.available);
        if (active || record.creation || record.phase === 'abandoning') await this.recover(record.systemId, undefined, write);
      } catch (error) { this.warnPending(error); }
    }
  }

  private warnPending(error: unknown) {
    console.warn('Pending UI package publication:', error && typeof error === 'object' && 'code' in error ? error.code : 'git_source_reconciliation');
  }
}
