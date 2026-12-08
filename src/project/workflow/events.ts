import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { projectEventActionSchema, projectEventSchema, type ProjectEvent, type ProjectEventsInput } from '../../contracts/project-events.js';
import type { WorkflowActor, WorkflowScope } from './records.js';

interface EventInput extends Pick<ProjectEvent, 'entityId' | 'entityKind' | 'action'> {
  operationId: string | null;
  contentRevision: string | null;
  correlationId?: string;
  from?: ProjectEvent['from'];
  to?: ProjectEvent['to'];
}

export function eventHead(db: DatabaseSync, projectKey: string): number {
  return Number(db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM project_events WHERE project_key = ?').get(projectKey)?.seq);
}

export function appendProjectEvent(db: DatabaseSync, scope: WorkflowScope, actor: WorkflowActor, at: number, event: EventInput): string {
  const eventId = randomUUID();
  db.prepare(`INSERT INTO project_events (event_id, project_key, seq, wc_id, entity_kind, entity_id, action,
    actor_id, actor_display, actor_kind, channel, credential_id, at, operation_id, from_json, to_json, content_revision, correlation_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(eventId, scope.projectKey, eventHead(db, scope.projectKey) + 1,
    scope.workingCopyId, event.entityKind, event.entityId, event.action, actor.actorId, actor.actorDisplay, actor.actorKind,
    actor.channel, actor.credentialId, at, event.operationId, event.from ? JSON.stringify(event.from) : null,
    event.to ? JSON.stringify(event.to) : null, event.contentRevision, event.correlationId ?? null);
  return eventId;
}

export function readProjectEvents(db: DatabaseSync, scope: WorkflowScope, filter: Pick<ProjectEventsInput, 'entityKind' | 'entityId' | 'actions' | 'includeDetails'>,
  limit: number, watermark?: number, after?: number) {
  const upper = watermark ?? eventHead(db, scope.projectKey);
  const actions = filter.actions ?? projectEventActionSchema.options;
  const clauses = [
    'project_key = ?', 'seq <= ?', 'seq < ?', `action IN (${actions.map(() => '?').join(',')})`,
    ...(filter.entityKind ? ['entity_kind = ?'] : []), ...(filter.entityId ? ['entity_id = ?'] : []),
  ];
  const savedName = filter.includeDetails ? `, (SELECT json_extract(t.descriptor_json, '$.descriptor.name')
    FROM trash_entries t WHERE t.project_key = project_events.project_key AND t.wc_id = project_events.wc_id
      AND (t.deleted_event = project_events.event_id OR t.restored_event = project_events.event_id)) AS displayName` : '';
  const rows = db.prepare(`SELECT event_id AS eventId, coalesce(wc_id, CASE WHEN action IN ('git_sources_imported','project_sources_saved') THEN entity_id END) AS workingCopyId,
    seq, entity_kind AS entityKind, entity_id AS entityId, action, actor_id AS actorId, actor_display AS actorDisplay,
    actor_kind AS actorKind, channel, credential_id AS credentialId, at, operation_id AS operationId,
    from_json AS fromJson, to_json AS toJson, content_revision AS contentRevision, correlation_id AS correlationId${savedName}
    FROM project_events WHERE ${clauses.join(' AND ')} ORDER BY seq DESC LIMIT ?`
  ).all(scope.projectKey, upper, after ?? upper + 1, ...actions,
    ...(filter.entityKind ? [filter.entityKind] : []), ...(filter.entityId ? [filter.entityId] : []), limit + 1);
  const baseline = db.prepare('SELECT imported_at AS at FROM workflow_imports WHERE project_key = ? AND wc_id = ?')
    .get(scope.projectKey, scope.workingCopyId);
  const visible = projectEventActionSchema.options;
  const first = db.prepare(`SELECT at FROM project_events WHERE project_key = ?
    AND action IN (${visible.map(() => '?').join(',')}) ORDER BY seq LIMIT 1`).get(scope.projectKey, ...visible);
  return {
    watermark: upper, more: rows.length > limit,
    historyStartsAt: first ? new Date(Number(first.at)).toISOString() : null,
    importedBaseline: baseline ? new Date(Number(baseline.at)).toISOString() : null,
    items: rows.slice(0, limit).map(({ at, fromJson, toJson, displayName, ...row }) => projectEventSchema.parse({
      ...row, ...(typeof displayName === 'string' ? { displayName } : {}),
      at: new Date(Number(at)).toISOString(), from: fromJson === null ? null : JSON.parse(String(fromJson)) as unknown,
      to: toJson === null ? null : JSON.parse(String(toJson)) as unknown,
    })),
  };
}
