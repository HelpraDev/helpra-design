import path from 'node:path';
import type { OutgoingHttpHeaders } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { externalIntegrationApi, gitBindingViewSchema, gitInitialSourceUrl, gitInitialStateSchema } from '../../src/contracts/external-integrations.js';
import { createService } from '../../src/service/index.js';
import { matchVersion, result } from './external-account.js';
import { externalEditorFixture } from './external-editor.js';
import type { gitCreationFixture } from './git-creation.js';

export const importedProject = z.object({ workingCopyId: z.string(), contentRevision: z.string(), manifest: z.object({
  name: z.string(), designSystemRef: z.object({ systemId: z.string() }).optional(),
}) });
export const importedSystem = z.object({ systemId: z.string(), name: z.string(), available: z.boolean() });

export function restorePreAutosyncSchema(database: DatabaseSync, version: 18 | 19) {
  database.exec(`
    DROP INDEX preview_grants_retired;
    DROP INDEX preview_grants_deadline;
    ALTER TABLE resource_grants DROP COLUMN preview_retired_at;
    ALTER TABLE resource_grants DROP COLUMN preview_deadline;
    DROP TABLE preview_lease_clock;
    DROP TABLE preview_asset_leases;
    DROP TABLE git_seed_reservations; DROP TABLE git_ui_binding_edits; DROP TABLE design_system_reservations;
    DROP TABLE git_system_incoming; DROP TABLE git_system_ui_exclusions; DROP TABLE git_ui_preview_pins;
    DROP TABLE git_ui_library_sources; DROP TABLE system_ui_library_versions;
    ALTER TABLE source_intents DROP COLUMN incoming_baseline;
    ALTER TABLE source_intents DROP COLUMN selects_design_system;
    ALTER TABLE git_bindings DROP COLUMN synced_owned_digest;
    ALTER TABLE mail_outbox DROP COLUMN message_id;
    ALTER TABLE invitations DROP COLUMN link_version;
    DROP INDEX mail_outbox_resend_link;
    ALTER TABLE mail_outbox DROP COLUMN resend_envelope;
  `);
  for (const table of ['git_bindings', 'git_system_sources']) {
    for (const column of ['last_checked_at', 'last_synced_at', 'sync_status', 'last_error_code', 'error_streak', 'next_retry_at']) {
      database.exec(`ALTER TABLE ${table} DROP COLUMN ${column};`);
    }
  }
  for (const column of ['synced_revision', 'ui_cached_oid', 'ui_previous_oid', 'initial_prepared_revision',
    'ui_requires_git_repo', 'ui_dependency_registration', 'unlink_registration']) {
    database.exec(`ALTER TABLE git_system_sources DROP COLUMN ${column};`);
  }
  if (version === 18) database.exec('ALTER TABLE git_system_sources DROP COLUMN initial_push_state;');
  database.prepare('DELETE FROM schema_migrations WHERE version > ?').run(version);
  database.exec(`PRAGMA user_version = ${version};`);
}

export async function gitCreationHttp(git: Awaited<ReturnType<typeof gitCreationFixture>>, mode: 'local' | 'external') {
  const external = mode === 'external' ? await externalEditorFixture({ integrationNetwork: git.provider.network }) : undefined;
  const local = mode === 'local' ? await createService({ stateDir: path.join(git.directory, 'editor'), integrationNetwork: git.provider.network }) : undefined;
  const headers = (await external?.session('admin'))?.headers ?? {};
  const localOrigin = local?.controlOrigin ?? '';

  async function request(endpoint: string, method = 'GET', body?: object, version?: number, extra: OutgoingHttpHeaders = {}) {
    const requestHeaders = { ...headers, ...(version === undefined ? {} : matchVersion(version)), ...extra };
    if (external) return external.raw(endpoint, requestHeaders, method, body);
    const localHeaders = new Headers();
    for (const [key, value] of Object.entries(requestHeaders)) if (typeof value === 'string') localHeaders.set(key, value);
    if (body) localHeaders.set('Content-Type', 'application/json');
    const response = await fetch(localOrigin + endpoint, { method, headers: localHeaders, body: body && JSON.stringify(body) });
    const text = await response.text();
    return { body: text, bytes: Buffer.from(text), status: response.status, headers: {} };
  }

  async function projectSync(project: z.infer<typeof importedProject>) {
    const copy = external && (await external.store.access({ action: 'listTargets', userId: external.memberIds.admin }))
      .find(row => row.workingCopyId === project.workingCopyId);
    if (!copy) {
      if (!local) throw new Error('Missing imported project');
      const endpoint = gitInitialSourceUrl('project', project.workingCopyId);
      return { action: (action: 'pull' | 'push') => request(endpoint, 'POST', { action }),
        state: async () => result(await request(endpoint), gitInitialStateSchema) };
    }
    const endpoint = externalIntegrationApi.binding(copy.projectKey);
    const binding = async () => result(await request(endpoint), gitBindingViewSchema);
    return {
      action: async (action: 'pull' | 'push') => request(endpoint + (action === 'pull' ? '/pull' : '/publish'),
        'POST', { expectedRevision: project.contentRevision }, (await binding()).version),
      state: async () => (await binding()).binding,
    };
  }

  return { request, projectSync, local, external, headers,
    close: async () => { await external?.close(); await local?.close(); } };
}
