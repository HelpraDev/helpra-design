import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DesignError, jsonValueSchema, type JsonValue } from '../../../contracts/common.js';
import type { ApplyChangesResult } from '../../../contracts/project.js';
import type { SnapshotReader } from '../../../contracts/project-read.types.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import { contained, hashBytes, validateCanonicalDirectory } from '../../../project/paths.js';
import { captureSourceReceipt } from '../../../project/source-receipt-context.js';
import { observeSourceReplay, recoverProject, sourceReceiptRecord } from '../../../project/transactions.js';
import type { ExternalStore } from '../store.js';
import type { SourceIntent, SourceManifest } from './protocol.js';
import { orderedJson } from './fingerprint.js';
import { frozenManifest, ownedGitDigest } from './source-manifest.js';
import type { ImportBaseline } from './import-baseline.js';

export interface SourceRequest {
  projectKey: string;
  workingCopyId: string;
  actorId: string | null;
  actorName: string;
  actorKind: 'agent' | 'human';
  channel: 'http' | 'mcp';
  action: string;
  input: unknown;
  operationId?: string;
  expectedRevision?: string;
  incomingOid?: string;
  incomingBaseline?: ImportBaseline;
  initialSnapshotRevision?: string;
  // A lifecycle-only edit may complete without recording a source intent.
  beforePrepare?(operationId: string): Promise<{ response: unknown } | undefined>;
  beforeWrite?(before: SnapshotReader, after: SnapshotReader, changed: ReadonlySet<string>): Promise<void>;
  beforeSeal?(intentId: string, receipt: ApplyChangesResult, after: SnapshotReader): Promise<void>;
}

const unresolved = () => new DesignError('git_source_reconciliation', 'A saved operation requires reconciliation.');
const changed = () => new DesignError('source_conflict', 'Project source changed.');
const conflict = () => new DesignError('operation_conflict', 'Operation ID already used for a different request.');
const jsonResponse = (value: unknown): JsonValue => jsonValueSchema.parse(JSON.parse(JSON.stringify(value)) as unknown);

export class SourceIntents {
  constructor(private readonly store: ExternalStore, private readonly workspace: ProjectWorkspace, private readonly wake: () => void) {}

  async root(workingCopyId: string): Promise<string> {
    const copy = (await this.workspace.listWorkingCopies()).find(row => row.workingCopyId === workingCopyId);
    if (!copy || !contained(path.join(this.workspace.workspaceRoot, 'projects'), copy.rootPath)) throw new DesignError('git_source_unavailable', 'The registered working copy is unavailable.');
    return validateCanonicalDirectory(copy.rootPath, { requireCanonical: true });
  }

  async apply(request: SourceRequest, run: (operationId: string, revision: string) => Promise<unknown>,
    replay: (receipt: ApplyChangesResult, resume: () => Promise<unknown>) => Promise<unknown> = async receipt => receipt,
    initialManifest?: () => Promise<SourceManifest>): Promise<unknown> {
    const { projectKey, workingCopyId, actorId, action, input, expectedRevision } = request;
    const root = await this.root(workingCopyId);
    await recoverProject(root);
    const requestHash = hashBytes(orderedJson([action, input]));
    const base = expectedRevision ?? (await this.workspace.revision(workingCopyId)).contentRevision;
    // Old editor clients without a request ID still share the same durable operation
    // for an identical edit against the same base.
    const opId = request.operationId ?? 'source-' + hashBytes(orderedJson([actorId, base, requestHash])).slice(7);
    const prior = await this.store.gitSync({ action: 'readIntent', projectKey, opId });
    if (prior) {
      if (prior.requestHash !== requestHash || prior.actorId !== actorId || prior.workingCopyId !== workingCopyId) throw conflict();
      if (prior.state === 'prepared') await this.recover(prior, root);
      const current = prior.state === 'prepared' ? await this.store.gitSync({ action: 'readIntent', projectKey, opId }) : prior;
      if (current?.state === 'applied') {
        if (current.response !== null) return current.response;
        const receipt = await sourceReceiptRecord(root, opId);
        if (receipt?.evidence?.intentId !== current.id || receipt.evidence.manifestHash !== current.manifestHash) throw unresolved();
        const value = await replay(receipt.result, () => this.replayReceipt(opId, current.baseRevision, run));
        await this.store.gitSync({ action: 'saveResponse', id: current.id, response: jsonResponse(value) });
        return value;
      }
      if (current?.state !== 'aborted' || current.baseRevision !== base) throw unresolved();
    } else {
      const receipt = await sourceReceiptRecord(root, opId);
      if (receipt) {
        if (receipt.evidence) throw unresolved();
        // Legacy receipts were hashed with the original local writer's payload.
        return this.replayReceipt(opId, base, run, true);
      }
    }
    const handled = await request.beforePrepare?.(opId);
    if (handled) return handled.response;
    if ((await this.workspace.revision(workingCopyId)).contentRevision !== base) throw changed();
    const intent = await this.store.gitSync({ action: 'prepareIntent', projectKey, workingCopyId, actorId, actorName: request.actorName,
      actorKind: request.actorKind, channel: request.channel, opId, requestHash, baseRevision: base,
      id: randomUUID(), now: Date.now(), incomingOid: request.incomingOid, incomingBaseline: request.incomingBaseline,
      initialSnapshotRevision: request.initialSnapshotRevision, selectsDesignSystem: action === 'design_set_project_design_system' });
    if (!intent) throw unresolved();

    const seal = async (writtenRoot: string, receipt: ApplyChangesResult) => {
      if (writtenRoot !== root || receipt.workingCopyId !== workingCopyId) throw unresolved();
      const manifest = await this.manifest(receipt, action, after => request.beforeSeal?.(intent.id, receipt, after));
      const manifestHash = await this.seal(intent, receipt.contentRevision, manifest);
      return { intentId: intent.id, manifestHash };
    };

    let value: unknown;
    try {
      value = await captureSourceReceipt({ operationId: opId, baseRevision: base, seal, beforeWrite: request.beforeWrite }, () => run(opId, base));
    } catch (error) {
      const current = await this.store.gitSync({ action: 'readIntent', projectKey, opId });
      if (current?.state === 'prepared') await this.recover(current, root);
      throw error;
    }
    const receipt = await sourceReceiptRecord(root, opId);
    if (receipt) await this.finishReceipt(intent, receipt, jsonResponse(value));
    else {
      if ((await this.workspace.revision(workingCopyId)).contentRevision !== base) {
        await this.store.gitSync({ action: 'settleIntent', id: intent.id, state: 'needs_reconciliation' });
        throw unresolved();
      }
      const hash = await this.seal(intent, base, initialManifest ? await initialManifest() : []);
      await this.finish(intent, base, hash, jsonResponse(value));
    }
    return value;
  }

  private async replayReceipt(id: string, base: string, run: (id: string, revision: string) => Promise<unknown>, legacyPayload = false) {
    const result = await observeSourceReplay(id, () => captureSourceReceipt({ operationId: id, baseRevision: base, legacyPayload,
      seal: async () => { throw conflict(); } },
      () => run(id, base)));
    if (!result.replayed) throw conflict();
    return result.result;
  }

  private async manifest(receipt: ApplyChangesResult, action: string, prepare: (after: SnapshotReader) => Promise<void> | undefined) {
    if (receipt.previousRevision === receipt.contentRevision) return [];
    const [before, after] = await Promise.all([receipt.beforeSnapshot, receipt.afterSnapshot].map(revision =>
      this.workspace.openCanonicalSnapshot(receipt.workingCopyId, revision, { requireSaved: true })));
    if (!before || !after) throw unresolved();
    const manifest = await frozenManifest(before, after, receipt.changedPaths, action);
    await prepare(after);
    return manifest;
  }

  private async seal(intent: SourceIntent, resultRevision: string, manifest: SourceManifest): Promise<string> {
    const manifestHash = hashBytes(JSON.stringify(manifest));
    if (!await this.store.gitSync({ action: 'sealIntent', id: intent.id, resultRevision, manifest, manifestHash })) throw unresolved();
    return manifestHash;
  }

  private async finish(intent: SourceIntent, resultRevision: string, manifestHash: string, response: JsonValue): Promise<void> {
    const ownedDigest = intent.incomingOid ? await ownedGitDigest(await this.workspace.openCanonicalSnapshot(
      intent.workingCopyId, resultRevision, { requireSaved: resultRevision !== intent.baseRevision })) : undefined;
    if (!await this.store.gitSync({ action: 'finishIntent', id: intent.id, resultRevision, manifestHash, response, ownedDigest,
      now: Date.now() })) throw unresolved();
    this.wake();
  }

  private async finishReceipt(intent: SourceIntent, receipt: NonNullable<Awaited<ReturnType<typeof sourceReceiptRecord>>>, response: JsonValue) {
    const { evidence, result } = receipt;
    if (evidence?.intentId !== intent.id || result.workingCopyId !== intent.workingCopyId || result.previousRevision !== intent.baseRevision) throw unresolved();
    await this.finish(intent, result.contentRevision, evidence.manifestHash, response);
  }

  private async recover(intent: SourceIntent, root: string): Promise<void> {
    try {
      await recoverProject(root);
      const receipt = await sourceReceiptRecord(root, intent.opId);
      if (receipt) return await this.finishReceipt(intent, receipt, null);
      if ((await this.workspace.revision(intent.workingCopyId)).contentRevision === intent.baseRevision) {
        await this.store.gitSync({ action: 'settleIntent', id: intent.id, state: 'aborted' });
        return;
      }
    } catch (error) {
      if (error instanceof DesignError && error.code.startsWith('external_store')) throw error;
    }
    await this.store.gitSync({ action: 'settleIntent', id: intent.id, state: 'needs_reconciliation' });
  }

  async recoverPrepared(incomingProjectKey?: string): Promise<boolean> {
    let recovered = false;
    let after = 0;
    for (;;) {
      const pending = await this.store.gitSync({ action: 'preparedIntents', after, incomingProjectKey });
      if (!pending.length) return recovered;
      for (const { projectKey, opId, sequence } of pending) {
        const intent = await this.store.gitSync({ action: 'readIntent', projectKey, opId });
        if (intent?.state === 'prepared') {
          const root = await this.root(intent.workingCopyId).catch(() => undefined);
          if (root) {
            await this.recover(intent, root);
            recovered = true;
          }
          else await this.store.gitSync({ action: 'settleIntent', id: intent.id, state: 'needs_reconciliation' });
        }
        after = sequence;
      }
    }
  }
}
