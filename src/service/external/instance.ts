import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { externalError, externalInstanceSchema, externalTransportSchema, type ExternalInstance,
  type ExternalOrigins, type ExternalTransportConfiguration } from '../../contracts/external.js';
import { validateOrigins } from '../../contracts/origins.js';

export function seedInstance(database: DatabaseSync): void {
  database.prepare('INSERT INTO instance (singleton, instance_id) VALUES (1, ?)').run(randomUUID());
}

export function readInstance(database: DatabaseSync): ExternalInstance {
  const row = database.prepare(`
    SELECT instance_id AS instanceId, control_origin AS controlOrigin, preview_origin AS previewOrigin,
           tls_mode AS tlsMode, admin_bootstrapped_at AS adminBootstrappedAt, config_version AS configVersion
    FROM instance WHERE singleton = 1
  `).get();
  if (!row) throw externalError('external_recovery_required');
  const parsed = externalInstanceSchema.safeParse(row);
  if (!parsed.success) throw externalError('external_schema_incompatible');
  const { controlOrigin, previewOrigin } = parsed.data;
  if (controlOrigin !== null && previewOrigin !== null) {
    try { validateOrigins({ controlOrigin, previewOrigin }, 'external'); }
    catch { throw externalError('external_schema_incompatible'); }
  } else if (controlOrigin !== previewOrigin) {
    throw externalError('external_schema_incompatible');
  }
  return parsed.data;
}

export function configureInstance(database: DatabaseSync, origins?: ExternalOrigins): void {
  const instance = readInstance(database);
  if (!origins) return;
  validateOrigins(origins, 'external');
  if (instance.controlOrigin === null) {
    const updated = database.prepare(`
      UPDATE instance SET control_origin = ?, preview_origin = ?, config_version = config_version + 1
      WHERE singleton = 1 AND config_version = ?
    `).run(origins.controlOrigin, origins.previewOrigin, instance.configVersion);
    if (updated.changes !== 1) throw externalError('external_origin_conflict');
  } else if (origins.controlOrigin !== instance.controlOrigin ||
             (!origins.derivedPreview && origins.previewOrigin !== instance.previewOrigin)) {
    throw externalError('external_origin_conflict');
  }
}

export function readTransport(database: DatabaseSync): ExternalTransportConfiguration | null {
  const row = database.prepare('SELECT tls_mode, tls_config_json FROM instance WHERE singleton = 1').get();
  if (!row) throw externalError('external_recovery_required');
  if (row.tls_mode === null && row.tls_config_json === null) return null;
  try {
    const transport = externalTransportSchema.parse(JSON.parse(String(row.tls_config_json)));
    if (transport.mode === row.tls_mode) return transport;
  } catch { /* A corrupted configuration needs operator recovery. */ }
  throw externalError('external_schema_incompatible');
}

export function configureTransport(database: DatabaseSync, transport: ExternalTransportConfiguration): null {
  const saved = readTransport(database);
  if (JSON.stringify(saved) !== JSON.stringify(transport)) {
    database.prepare(`
      UPDATE instance SET tls_mode = ?, tls_config_json = ?, config_version = config_version + 1
      WHERE singleton = 1
    `).run(transport.mode, JSON.stringify(transport));
  }
  return null;
}
