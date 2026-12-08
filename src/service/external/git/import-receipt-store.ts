import type { DatabaseSync } from 'node:sqlite';
import { hashBytes } from '../../../project/paths.js';
import { projectManifestFile } from './import-baseline.js';
import { manifestSchema, type SyncAction } from './protocol.js';

export function readImportReceiptHistory(db: DatabaseSync, input: SyncAction<'readImportReceiptHistory'>) {
  const cutoff = input.beforeSequence ?? null;
  const rows = db.prepare(`WITH acknowledged AS (
    SELECT i.sequence, j.base_oid AS baseOid, coalesce(i.incoming_oid, j.commit_oid) AS oid,
    i.base_revision AS beforeRevision, coalesce(i.initial_snapshot_revision, i.result_revision) AS resultRevision,
    i.manifest_of_paths AS manifest, i.manifest_hash AS manifestHash
    FROM source_intents i LEFT JOIN git_jobs j ON j.intent_id = i.id AND j.sequence = i.sequence
      AND j.project_key = i.project_key AND j.binding_version = i.binding_version AND j.state = 'synced' AND j.base_oid IS NOT NULL
    WHERE i.project_key = ? AND i.wc_id = ? AND i.binding_version = ? AND i.state = 'applied'
      AND (i.incoming_oid IS NOT NULL OR j.commit_oid IS NOT NULL)
      AND (? IS NULL OR i.sequence < ?)
  ) SELECT * FROM acknowledged
    WHERE sequence >= coalesce(
      (SELECT min(sequence) FROM acknowledged, json_each(manifest)
        WHERE ? IS NULL AND value ->> '$.path' = ? AND value ->> '$.beforeHash' = ?),
      (SELECT max(sequence) FROM acknowledged
        WHERE ? = ? AND baseOid IS NULL AND beforeRevision = resultRevision AND manifest = '[]')
    )
    ORDER BY sequence DESC`).iterate(input.projectKey, input.workingCopyId, input.version,
      cutoff, cutoff, cutoff, input.path, input.beforeHash, input.localHash, input.beforeHash);
  const chain = [];
  let hash = input.localHash;
  let expectedOid: string | null = input.oid;
  // A full history starts at the binding tip. A prefix ends at an outbound
  // base OID, and its final revision gap is checked with the other saved snapshots.
  for (const { sequence, baseOid, oid, beforeRevision, resultRevision, manifest, manifestHash } of rows) {
    if ((!chain.length && cutoff === null && resultRevision !== input.revision) || (expectedOid !== null && expectedOid !== oid) ||
        typeof beforeRevision !== 'string' || typeof manifest !== 'string' || hashBytes(manifest) !== manifestHash) return null;
    const parsed = manifestSchema.safeParse(JSON.parse(manifest) as unknown);
    if (!parsed.success) return null;
    const files = parsed.data.filter(file => file.path === projectManifestFile || file.path === 'design.lock.json');
    const changed = files.find(file => file.path === input.path);
    if (changed) {
      if (!changed.beforeHash || changed.afterHash !== hash || changed.snapshotHash !== hash) return null;
      hash = changed.beforeHash;
    }
    chain.push({ sequence, baseOid, oid, beforeRevision, resultRevision, files, empty: parsed.data.length === 0 });
    expectedOid = typeof baseOid === 'string' ? baseOid : null;
  }
  const origin = chain.pop();
  return origin && hash === input.beforeHash ? { origin, successors: chain.reverse() } : null;
}
