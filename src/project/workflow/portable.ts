import type { DatabaseSync } from 'node:sqlite';
import { caseFold } from 'unicode-case-folding';
import { z } from 'zod';
import { DesignError, idSchema, revisionSchema } from '../../contracts/common.js';
import type { ProjectTopology } from '../../contracts/project.js';
import { workflowStatusSchema, type WorkflowStatus } from '../../contracts/workflow.js';
import { approvalRevision, legacyApprovalPath, type LegacyApprovalState } from '../approval-state.js';
import { isMissing, jsonText, readProjectBytes } from '../paths.js';
import { categories, type WorkflowState } from './records.js';

export const portableWorkflowPath = '.system/review/workflow-v1.json';
const portableStatus = workflowStatusSchema.omit({ version: true });
export const portableWorkflowSchema = z.strictObject({
  schemaVersion: z.literal(1), contentRevision: revisionSchema, reviewDigest: revisionSchema,
  statuses: z.array(portableStatus).min(4).max(60000),
  assignments: z.record(idSchema, idSchema),
});
export type PortableWorkflow = z.infer<typeof portableWorkflowSchema>;
export type WorkflowArchiveMembers = ReadonlyMap<string, Buffer>;
export const normalizeWorkflowName = (name: string) => caseFold(name.normalize('NFKC').replace(/\s+/gu, ' ')).normalize('NFKC');

export function workflowArchiveMembers(state: WorkflowState, legacy: LegacyApprovalState, topology: ProjectTopology,
  contentRevision: string): WorkflowArchiveMembers {
  const visible = new Set(topology.artboards.map(({ value }) => value.id));
  const statuses = state.statuses.map(({ version: _version, ...row }) => row);
  const assignments = Object.fromEntries(state.assignments.flatMap(row =>
    row.statusId && visible.has(row.artboardId) ? [[row.artboardId, row.statusId]] : []));
  const portable = portableWorkflowSchema.parse({ schemaVersion: 1, contentRevision,
    reviewDigest: approvalRevision(legacy, topology), statuses, assignments });
  return new Map([[legacyApprovalPath, Buffer.from(jsonText(legacy))], [portableWorkflowPath, Buffer.from(jsonText(portable))]]);
}

export async function readPortableWorkflow(root: string): Promise<PortableWorkflow | undefined> {
  try {
    const bytes = await readProjectBytes(root, portableWorkflowPath, true);
    return portableWorkflowSchema.parse(JSON.parse(bytes.toString('utf8')));
  } catch (error) {
    if (!isMissing(error)) throw new DesignError('review_unavailable', 'Portable workflow data could not be verified.');
  }
}

export function importPortableStatuses(db: DatabaseSync, projectKey: string, portable: PortableWorkflow,
  legacy: Record<string, { status: WorkflowStatus['category'] } | null>) {
  const byId = new Map(portable.statuses.map(row => [row.statusId, row]));
  const names = new Set(portable.statuses.filter(row => !row.archivedAt)
    .map(row => JSON.stringify([row.category, normalizeWorkflowName(row.name)])));
  if (portable.statuses.length !== byId.size || names.size !== portable.statuses.filter(row => !row.archivedAt).length ||
      categories.some(category => !byId.get(category)?.isDefault) ||
      portable.statuses.some(row => row.isDefault !== (row.statusId === row.category) || row.isDefault && row.archivedAt) ||
      Object.entries(portable.assignments).some(([id, statusId]) => {
        const status = byId.get(statusId);
        return !Object.hasOwn(legacy, id) || !status || status.archivedAt || status.category !== legacy[id]?.status;
      })) throw new DesignError('review_unavailable', 'The portable workflow differs from its v1 approval checkpoint.');
  const save = db.prepare(`INSERT INTO workflow_statuses(project_key,status_id,category,name,name_key,color,sort_key,is_default,archived_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(project_key,status_id) DO UPDATE SET
    name=excluded.name,name_key=excluded.name_key,color=excluded.color,sort_key=excluded.sort_key`);
  for (const row of [...portable.statuses].sort((a, b) => Number(b.isDefault) - Number(a.isDefault))) {
    save.run(projectKey, row.statusId, row.category, row.name, normalizeWorkflowName(row.name), row.color, row.sortKey,
      Number(row.isDefault), row.archivedAt ? Date.parse(row.archivedAt) : null);
  }
}
