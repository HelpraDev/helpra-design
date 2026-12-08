import { on } from 'node:events';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import { DesignError } from '../../contracts/design-error.js';
import { externalError, isExternalFailureCode, type ExternalFailureCode } from '../../contracts/external.js';
import type { z } from 'zod';
import { validateOrigins } from '../../contracts/origins.js';
import { externalStateFiles, hasExternalBackup } from '../../project/design-workspace.js';
import { entryStat, validateCanonicalDirectory } from '../../project/paths.js';
import { configureInstance, configureTransport, readInstance, readTransport, seedInstance } from './instance.js';
import { acquireInstanceLease, inspectSqliteSidecars } from './instance-lease.js';
import { configureDatabase, migrateDatabase } from './migrations.js';
import { ensurePrivateDirectory, ensurePrivateFile, inspectPrivateFile, prepareExternalState } from './private-storage.js';
import type { StoreResponse } from './store.js';
import { beginLogin, bootstrapAdmin, createSession, inTransaction, readSession, recordLoginFailure, revokeSession, touchSession } from './auth-store.js';
import { storeConfigurationSchema, storeMessageSchema, storeRequestEnvelopeSchema, type StoreCommand } from './store-protocol.js';
import { projectStore } from './project-store.js';
import { createAccountStore } from './account-store.js';
import { pruneAccountSecrets } from './mail-outbox.js';
import { externalKeySource } from './integrations/keyring.js';
import { createIntegrationStore } from './integrations/store.js';
import { gitSyncStore } from './git/store.js';
import { createOAuthStore } from './oauth/store.js';
import { installAccountSearch } from './memberships.js';
import { bridgeStore } from './bridge/store.js';
import { workflowStore } from './workflow/store.js';

function failureCode(error: unknown): ExternalFailureCode {
  if (error instanceof DesignError && isExternalFailureCode(error.code)) return error.code;
  if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number') {
    const primary = error.errcode & 0xff;
    if (primary === 5 || primary === 6) return 'external_store_busy';
  }
  return 'external_store_unavailable';
}

async function prepareDatabaseFile(filename: string, backupDir: string, initializedMarker: string): Promise<boolean> {
  const existing = await inspectPrivateFile(filename);
  const [sidecars, backups, initialized] = await Promise.all([
    inspectSqliteSidecars(filename), entryStat(backupDir), inspectPrivateFile(initializedMarker),
  ]);
  if (backups) await ensurePrivateDirectory(backupDir);
  const requireInstance = Boolean(initialized) || await hasExternalBackup(backupDir, 1);
  if ((requireInstance || sidecars) && !existing?.size) throw externalError('external_recovery_required');
  if (!existing) await ensurePrivateFile(filename);
  return requireInstance;
}

async function assertDatabaseBeforeLease(filename: string, backupDir: string, initializedMarker: string): Promise<void> {
  // These artifacts are produced only after a successful commit. Observe them before checking the database.
  const initialized = Boolean(await entryStat(initializedMarker)) || await hasExternalBackup(backupDir, 1);
  if (initialized && !(await entryStat(filename))?.size) throw externalError('external_recovery_required');
}

function respond(port: MessagePort, response: StoreResponse): void {
  port.postMessage(response);
}

function dispatch(database: DatabaseSync, accounts: ReturnType<typeof createAccountStore>,
  integrations: ReturnType<typeof createIntegrationStore>, oauth: ReturnType<typeof createOAuthStore>, command: StoreCommand): unknown {
  switch (command.type) {
    case 'readInstance': return readInstance(database);
    case 'readTransport': return readTransport(database);
    case 'configure': return inTransaction(database, () => {
      configureInstance(database, command.origins);
      return configureTransport(database, command.transport);
    });
    case 'bootstrap': return bootstrapAdmin(database, command);
    case 'beginLogin': return beginLogin(database, command);
    case 'recordLoginFailure': return recordLoginFailure(database, command);
    case 'createSession': return createSession(database, command);
    case 'readSession': return readSession(database, command);
    case 'touchSession': return touchSession(database, command);
    case 'revokeSession': return revokeSession(database, command);
    case 'access': return projectStore(database, command.input);
    case 'account': return accounts(command.input);
    case 'integration': return integrations(command.input);
    case 'oauth': return oauth(command.input);
    case 'gitSync': return gitSyncStore(database, command.input);
    case 'bridge': return bridgeStore(database, command.input);
    case 'workflow': return workflowStore(database, command.input);
  }
}

async function serve(port: MessagePort, database: DatabaseSync, stateDir: string): Promise<void> {
  const messages = on(port, 'message', { close: ['close'] });
  const keys = externalKeySource(database, stateDir);
  const accounts = createAccountStore(database, keys);
  const integrations = createIntegrationStore(database, keys);
  const oauth = createOAuthStore(database, stateDir);
  respond(port, { type: 'ready' });
  for await (const [value] of messages) {
    try {
      const input = storeMessageSchema.parse(value);
      if ('type' in input) return;
      respond(port, { type: 'result', id: input.id, value: await dispatch(database, accounts, integrations, oauth, input.command) });
    } catch (error) {
      const envelope = storeRequestEnvelopeSchema.safeParse(value);
      respond(port, { type: 'requestFailure', id: envelope.success ? envelope.data.id : 0, code: failureCode(error) });
    }
  }
}

async function run(port: MessagePort, config: z.infer<typeof storeConfigurationSchema>): Promise<void> {
  const origins = config.mode === 'external' ? config.origins : undefined;
  if (origins) validateOrigins(origins, 'external');
  const stateDir = config.mode === 'external' ? await prepareExternalState(config.stateDir)
    : path.join(await validateCanonicalDirectory(config.workspaceRoot, { requireCanonical: true }), '.git-profiles');
  // A fixed hidden directory in the already admitted local workspace keeps profile data out of portable sources.
  if (config.mode === 'local-git') await ensurePrivateDirectory(stateDir);
  const filename = path.join(stateDir, externalStateFiles.database);
  const backupDir = path.join(stateDir, externalStateFiles.backups);
  const initializedMarker = path.join(stateDir, externalStateFiles.initialized);
  await assertDatabaseBeforeLease(filename, backupDir, initializedMarker);
  const release = await acquireInstanceLease(stateDir);
  try {
    const requireInstance = await prepareDatabaseFile(filename, backupDir, initializedMarker);
    const database = new DatabaseSync(filename, { allowExtension: false });
    try {
      configureDatabase(database, { requireInstance });
      await inspectSqliteSidecars(filename);
      await migrateDatabase(database, {
        filename, backupDir, requireInstance, seed: () => seedInstance(database), configure: () => configureInstance(database, origins),
      });
      readTransport(database);
      await inspectSqliteSidecars(filename);
      await ensurePrivateFile(initializedMarker);
      installAccountSearch(database);
      inTransaction(database, () => pruneAccountSecrets(database, Date.now()));
      await serve(port, database, stateDir);
    } finally { database.close(); }
  } finally { release(); }
}

if (parentPort) {
  const port = parentPort;
  try { await run(port, storeConfigurationSchema.parse(workerData)); }
  catch (error) { respond(port, { type: 'failure', code: failureCode(error) }); }
  finally { port.close(); }
}
