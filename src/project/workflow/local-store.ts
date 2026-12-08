import { open } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { DesignError } from '../../contracts/common.js';
import type { ProjectTopology } from '../../contracts/project.js';
import { ownProperty } from '../../shared/own-property.js';
import type { LegacyApprovalState } from '../approval-state.js';
import { readApprovalState } from '../approval-state.js';
import { entryStat, resolveProjectPath } from '../paths.js';
import { commitAssignments, type AssignmentTransition } from './assignments.js';
import { importLegacyWorkflow, importPayload } from './import-v1.js';
import { localJournalTables, localTransaction, observedLegacy, prepareLegacyJournal, recordLegacyImage, recoverLocalWorkflowJournal } from './local-journal.js';
import { readPortableWorkflow, workflowArchiveMembers, type PortableWorkflow } from './portable.js';
import type { MutationContext } from './receipts.js';
import type { WorkflowActor, WorkflowScope } from './records.js';
import { workflowTables } from './schema.js';
import { approvalProjection, readWorkflowState, requireWorkflowState, statusById } from './state.js';

export const localWorkflowPath = '.system/local/workflow.sqlite';
const localTables = `
  CREATE TABLE projects (project_key TEXT PRIMARY KEY, workflow_version INTEGER NOT NULL DEFAULT 1,
    review_seq INTEGER NOT NULL DEFAULT 0, visibility_version INTEGER NOT NULL DEFAULT 1) STRICT;
  CREATE TABLE project_copies (wc_id TEXT PRIMARY KEY, project_key TEXT NOT NULL REFERENCES projects(project_key),
    UNIQUE(project_key, wc_id)) STRICT;
  CREATE TABLE project_events (
    event_id TEXT PRIMARY KEY, project_key TEXT NOT NULL REFERENCES projects(project_key), seq INTEGER NOT NULL, wc_id TEXT,
    entity_kind TEXT NOT NULL, entity_id TEXT NOT NULL, action TEXT NOT NULL, actor_id TEXT, actor_display TEXT NOT NULL,
    actor_kind TEXT NOT NULL, channel TEXT NOT NULL, credential_id TEXT, at INTEGER NOT NULL, operation_id TEXT, from_json TEXT,
    to_json TEXT, content_revision TEXT, correlation_id TEXT, UNIQUE (project_key, seq)
  ) STRICT;
  ${workflowTables}
  ${localJournalTables}
`;

const scope: WorkflowScope = { projectKey: 'local', workingCopyId: 'local' };
const legacyActor: WorkflowActor = { actorId: null, actorDisplay: 'Legacy workflow', actorKind: 'legacy', channel: 'legacy', credentialId: null };
export const localActor = (kind: 'human' | 'agent', channel?: 'mcp', display: string = kind): WorkflowActor =>
  ({ actorId: null, actorDisplay: display, actorKind: kind, channel: channel ?? 'local', credentialId: null });
export interface LocalWorkflowSource { root: string; topology: ProjectTopology; contentRevision: string }

export const hasLocalWorkflow = async (root: string) => Boolean(await entryStat(await resolveProjectPath(root, localWorkflowPath, { internal: true })));

export async function locallyTrashedArtboards(root: string): Promise<ReadonlySet<string>> {
  if (!await hasLocalWorkflow(root)) return new Set();
  const db = await openLocalDatabase(root, false, true);
  try {
    if (!db.prepare('PRAGMA user_version').get()?.user_version) return new Set();
    const rows = db.prepare("SELECT entity_id AS id FROM trash_entries WHERE entity_kind = 'artboard' AND restored_event IS NULL").all();
    return new Set(rows.flatMap(({ id }) => typeof id === 'string' ? [id] : []));
  } finally { db.close(); }
}

async function openLocalDatabase(root: string, writable: boolean, readOnly = false) {
  const filename = await resolveProjectPath(root, localWorkflowPath, { internal: true, createParents: writable });
  const existing = await entryStat(filename);
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1)) {
    throw new DesignError('review_unavailable', 'Local workflow database is unavailable.');
  }
  const memory = !existing && !writable;
  if (!existing && writable) await (await open(filename, 'wx', 0o600)).close();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(memory ? ':memory:' : filename, { allowExtension: false, readOnly });
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 750; PRAGMA synchronous = FULL');
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (!version && readOnly) return db;
    if (!version) localTransaction(db, () => {
      db.exec(localTables);
      db.prepare('INSERT INTO projects (project_key) VALUES (?)').run(scope.projectKey);
      db.prepare('INSERT INTO project_copies (project_key, wc_id) VALUES (?, ?)').run(scope.projectKey, scope.workingCopyId);
      db.exec('PRAGMA user_version = 1');
    });
    else if (version !== 1) throw new DesignError('review_unavailable', 'Unsupported local workflow schema.');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function recoverExistingLocalWorkflow(root: string): Promise<void> {
  if (!await hasLocalWorkflow(root)) return;
  const db = await openLocalDatabase(root, false);
  try { await recoverLocalWorkflowJournal(db, root); } finally { db.close(); }
}

export async function readExistingLocalWorkflow<T>(root: string, run: (db: DatabaseSync, scope: WorkflowScope) => T) {
  if (!await hasLocalWorkflow(root)) return;
  const db = await openLocalDatabase(root, false, true);
  try {
    if (db.prepare('PRAGMA user_version').get()?.user_version) return run(db, scope);
  } finally { db.close(); }
}

export async function readConsistentLocalWorkflow<T>(source: LocalWorkflowSource, run: (db: DatabaseSync, scope: WorkflowScope) => T) {
  const legacy = await readApprovalState(source.root);
  const db = await openLocalDatabase(source.root, false, true);
  try {
    if (!db.prepare('PRAGMA user_version').get()?.user_version) return;
    db.exec('BEGIN');
    if (db.prepare('SELECT 1 FROM local_workflow_journal').get()) return;
    const known = observedLegacy(db);
    if (!known || JSON.stringify(known) !== JSON.stringify(legacy)) return;
    return { value: run(db, scope) };
  } finally { db.close(); }
}

export function localContext(source: Pick<LocalWorkflowSource, 'contentRevision'>, actor: WorkflowActor,
  operation: string, operationId: string, fingerprint: string): MutationContext {
  return { ...scope, actor, operation, operationId, fingerprint, now: Date.now(), contentRevision: source.contentRevision };
}

function syncLegacyImage(db: DatabaseSync, source: LocalWorkflowSource, image: LegacyApprovalState, portable?: PortableWorkflow) {
  const observed = observedLegacy(db);
  if (!readWorkflowState(db, scope) || !observed) {
    importLegacyWorkflow(db, scope, importPayload(image, source.topology, source.contentRevision, portable), Date.now());
    recordLegacyImage(db, image);
  } else if (JSON.stringify(image) !== JSON.stringify(observed)) {
    const context = localContext(source, legacyActor, 'legacy_observation', 'legacy-observation', source.contentRevision);
    observeLegacyAssignments(db, source, observed, image, context);
    recordLegacyImage(db, image);
  }
}

function observeLegacyAssignments(db: DatabaseSync, source: LocalWorkflowSource, before: LegacyApprovalState, after: LegacyApprovalState, ctx: MutationContext) {
  const state = requireWorkflowState(db, scope);
  const statuses = new Map(state.statuses.map(status => [status.statusId, status]));
  const assigned = new Map(state.assignments.map(row => [row.artboardId, row]));
  const fallback = new Map(source.topology.artboards.map(({ value }) => [value.id, value.approval]));
  const ids = new Set([...Object.keys(before.approvals), ...Object.keys(after.approvals)]);
  const changes = [...ids].flatMap((artboardId): AssignmentTransition[] => {
    const old = Object.hasOwn(before.approvals, artboardId) ? before.approvals[artboardId] : fallback.get(artboardId);
    const approval = Object.hasOwn(after.approvals, artboardId) ? after.approvals[artboardId] : fallback.get(artboardId);
    if (JSON.stringify(old) === JSON.stringify(approval)) return [];
    const prior = assigned.get(artboardId)?.statusId ?? null;
    const next = approval?.status ?? null;
    return [{ previousExplicit: prior !== null, previousStatus: statusById(statuses, prior), nextStatus: statusById(statuses, next),
      statusChanged: prior !== next, next: { artboardId, statusId: next, note: approval?.note ?? null, attachmentIds: approval?.attachmentIds ?? null,
        updatedAt: approval?.updatedAt ?? null, updatedBy: approval?.updatedBy ?? null, updatedById: null } }];
  });
  commitAssignments(db, ctx, changes);
}

/** Caller owns the existing working-copy writer lease for this DB and the v1 JSON. */
export async function saveLocalLegacyChange(source: LocalWorkflowSource, before: LegacyApprovalState, after: LegacyApprovalState, ctx: MutationContext) {
  const db = await openLocalDatabase(source.root, true);
  try {
    const portable = readWorkflowState(db, scope) ? undefined : await readPortableWorkflow(source.root);
    localTransaction(db, () => {
      syncLegacyImage(db, source, before, portable);
      observeLegacyAssignments(db, source, before, after, ctx);
      prepareLegacyJournal(db, before, after);
    });
    await recoverLocalWorkflowJournal(db, source.root);
  } finally { db.close(); }
}

export async function withLocalWorkflow<T>(source: LocalWorkflowSource, write: boolean,
  run: (db: DatabaseSync, scope: WorkflowScope) => T): Promise<T> {
  const db = await openLocalDatabase(source.root, write);
  try {
    await recoverLocalWorkflowJournal(db, source.root);
    const legacy = await readApprovalState(source.root);
    const portable = readWorkflowState(db, scope) ? undefined : await readPortableWorkflow(source.root);
    const result = localTransaction(db, () => {
      syncLegacyImage(db, source, legacy, portable);
      const before = requireWorkflowState(db, scope);
      const result = run(db, scope);
      const after = requireWorkflowState(db, scope);
      if (write && before.reviewSequence !== after.reviewSequence) {
        const projection = approvalProjection(after);
        const old = new Map(before.assignments.map(row => [row.artboardId, JSON.stringify(row)]));
        const changedIds = after.assignments.filter(row => old.get(row.artboardId) !== JSON.stringify(row)).map(row => row.artboardId);
        const sequence = Math.max(legacy.sequence + 1, after.reviewSequence);
        const approvals = { ...legacy.approvals,
          ...Object.fromEntries(changedIds.map(id => [id, ownProperty(projection.approvals, id) ?? null])) };
        const approvalVersions = { ...legacy.approvalVersions, ...Object.fromEntries(changedIds.map(id => [id, sequence])) };
        prepareLegacyJournal(db, legacy, { ...legacy, sequence, approvals, approvalVersions });
      }
      return result;
    });
    if (write) await recoverLocalWorkflowJournal(db, source.root);
    return result;
  } finally { db.close(); }
}

export async function localWorkflowArchive(source: LocalWorkflowSource) {
  if (!await hasLocalWorkflow(source.root)) return new Map();
  const db = await openLocalDatabase(source.root, false);
  try {
    await recoverLocalWorkflowJournal(db, source.root);
    const legacy = await readApprovalState(source.root);
    const state = readWorkflowState(db, scope);
    if (!state || JSON.stringify(legacy) !== JSON.stringify(observedLegacy(db))) {
      // The original JSON may have been edited by a v1 client since the last v2 operation.
      return new Map();
    }
    return workflowArchiveMembers(state, legacy, source.topology, source.contentRevision);
  } finally { db.close(); }
}
