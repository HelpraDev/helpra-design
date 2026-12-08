import { gitAutoSyncStore } from '../git/auto-sync-store.js';
import type { DatabaseSync } from 'node:sqlite';
import { readInstance } from '../instance.js';
import { readBinding, removeBinding, saveBinding } from './bindings.js';
import { gitCredential, listGitProfiles, readGitProfile, recordGitVerification, removeGitProfile, saveGitProfile } from './git-profiles.js';
import type { ExternalKeySource } from './keyring.js';
import type { IntegrationCommand } from './protocol.js';
import { rotateExternalKey } from './rotation.js';
import { IntegrationSecrets } from './secrets.js';
import { detachGitSystem, finishImportProject, hasImportSystem, readImportProject, registerGitProject, registerGitSystem, removeLocalGitProject } from './import-store.js';
import { readSmtp, saveSmtp, smtpCredential } from './smtp-store.js';
import { advanceInitialSource, finishInitialSource, markLegacySystemReplay, prepareInitialSource, readInitialSource,
  rejectInitialSystemPush } from './initial-source-store.js';
import { readImportReceipt } from './import-receipts.js';
import { cancelSystemGitUnlink, finishSystemGitUnlink, pendingSystemGitUnlinks, prepareSystemGitUnlink, readSystemGitBinding } from './system-binding-store.js';

export function createIntegrationStore(db: DatabaseSync, keys: ExternalKeySource) {
  const { instanceId } = readInstance(db);
  async function secrets(create = false) {
    const loaded = await keys(create);
    return loaded && new IntegrationSecrets(db, loaded, instanceId);
  }
  return async (input: IntegrationCommand): Promise<unknown> => {
    switch (input.action) {
      case 'listGitProfiles': return listGitProfiles(db);
      case 'readGitProfile': return readGitProfile(db, input.id);
      case 'gitCredential': return gitCredential(db, await secrets(), input);
      case 'saveGitProfile': return saveGitProfile(db, input.profile.secret === undefined ? undefined : await secrets(true), input);
      case 'recordGitVerification': return recordGitVerification(db, input);
      case 'removeGitProfile': return removeGitProfile(db, input);
      case 'readBinding': return readBinding(db, input.projectKey);
      case 'saveBinding': return saveBinding(db, input);
      case 'removeBinding': return removeBinding(db, input);
      case 'registerGitProject': return registerGitProject(db, input);
      case 'registerGitSystem': return registerGitSystem(db, input);
      case 'readGitImportReceipt': return readImportReceipt(db, input);
      case 'readImportProject': return readImportProject(db, input.importId);
      case 'hasImportSystem': return hasImportSystem(db, input.importId, input.systemId);
      case 'finishImportProject': return finishImportProject(db, input.importId);
      case 'removeLocalGitProject': return removeLocalGitProject(db, input.workingCopyId);
      case 'readLocalGitKey': return db.prepare('SELECT project_key FROM project_copies WHERE wc_id = ? AND retired_at IS NULL')
        .get(input.workingCopyId)?.project_key ?? null;
      case 'listLocalGitProjects': return db.prepare('SELECT wc_id FROM project_copies WHERE retired_at IS NULL').all().map(row => row.wc_id);
      case 'detachGitSystem': return detachGitSystem(db, input);
      case 'readSystemGitBinding': return readSystemGitBinding(db, input);
      case 'readSystemUiDependency': {
        const stored = db.prepare('SELECT ui_requires_git_repo AS required FROM git_system_sources WHERE system_id = ? AND ui_dependency_registration = ?')
          .get(input.systemId, input.registration);
        return stored?.required == null ? null : stored.required === 1;
      }
      case 'recordSystemUiDependency': return db.prepare(`UPDATE git_system_sources SET ui_requires_git_repo = ?, ui_dependency_registration = ?
        WHERE system_id = ? AND unlink_pending = 0`)
        .run(input.required === null ? null : Number(input.required), input.registration ?? null, input.systemId).changes === 1;
      case 'prepareSystemGitUnlink': return prepareSystemGitUnlink(db, input);
      case 'pendingSystemGitUnlinks': return pendingSystemGitUnlinks(db);
      case 'cancelSystemGitUnlink': return cancelSystemGitUnlink(db, input);
      case 'finishSystemGitUnlink': return finishSystemGitUnlink(db, input);
      case 'listPreparedSystemPublications':
        return db.prepare('SELECT system_id FROM git_system_sources WHERE initial_prepared_oid IS NOT NULL').all().map(row => row.system_id);
      case 'readInitialSource': return readInitialSource(db, input);
      case 'advanceInitialSource': return advanceInitialSource(db, input);
      case 'prepareInitialSource': return prepareInitialSource(db, input);
      case 'finishInitialSource': return finishInitialSource(db, input);
      case 'rejectInitialSystemPush': return rejectInitialSystemPush(db, input);
      case 'markLegacySystemReplay': return markLegacySystemReplay(db, input);
      case 'readSmtp': return readSmtp(db);
      case 'smtpCredential': return smtpCredential(db, await secrets(), input.version);
      case 'saveSmtp': return saveSmtp(db, input.settings?.secret === undefined ? undefined : await secrets(true), input);
      case 'rotateKey': return rotateExternalKey(db, keys, instanceId);
      default: return gitAutoSyncStore(db, input);
    }
  };
}
