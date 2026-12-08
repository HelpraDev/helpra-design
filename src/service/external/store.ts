import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { DesignError } from '../../contracts/design-error.js';
import { externalError, externalInstanceSchema, isExternalFailureCode, type ExternalFailureCode,
  externalTransportSchema, type ExternalInstance, type ExternalStartConfiguration } from '../../contracts/external.js';
import { loginAttemptSchema, type StoreCommand, type storeConfigurationSchema } from './store-protocol.js';
import { externalSignedInStateSchema } from '../../contracts/external-auth.js';
import { accountResults, type AccountCommand } from './account-protocol.js';
import { integrationResults, type IntegrationCommand } from './integrations/protocol.js';
import { accessResults, type AccessCommand } from './project-protocol.js';
import { syncResults, type SyncCommand } from './git/protocol.js';
import { oauthResults, type OAuthCommand } from './oauth/protocol.js';
import { bridgeResults, type BridgeCommand } from './bridge/protocol.js';
import { workflowFailureSchema, workflowResults, type WorkflowCommand, type WorkflowResults } from './workflow/protocol.js';

export const EXTERNAL_QUEUE_LIMIT = 32;

const responseSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({ type: z.literal('result'), id: z.number().int(), value: z.unknown() }),
  z.strictObject({ type: z.literal('requestFailure'), id: z.number().int(), code: z.custom<ExternalFailureCode>(isExternalFailureCode) }),
  z.strictObject({ type: z.literal('failure'), code: z.custom<ExternalFailureCode>(isExternalFailureCode) }),
]);
export type StoreResponse = z.infer<typeof responseSchema>;

const resultSchemas = {
  readInstance: externalInstanceSchema,
  readTransport: externalTransportSchema.nullable(),
  configure: z.null(),
  bootstrap: z.null(),
  beginLogin: loginAttemptSchema,
  recordLoginFailure: z.null(),
  createSession: externalSignedInStateSchema.nullable(),
  readSession: externalSignedInStateSchema.nullable(),
  touchSession: z.boolean(),
  revokeSession: z.null(),
} satisfies Record<Exclude<StoreCommand['type'], 'access' | 'account' | 'integration' | 'oauth' | 'gitSync' | 'bridge' | 'workflow'>, z.ZodType>;

type AccountResults = { [Action in keyof typeof accountResults]: z.output<(typeof accountResults)[Action]> };
type AccessResults = { [Action in keyof typeof accessResults]: z.output<(typeof accessResults)[Action]> };
type IntegrationResults = { [Action in keyof typeof integrationResults]: z.output<(typeof integrationResults)[Action]> };
type OAuthResults = { [Action in keyof typeof oauthResults]: z.output<(typeof oauthResults)[Action]> };
type SyncResults = { [Action in keyof typeof syncResults]: z.output<(typeof syncResults)[Action]> };
type BridgeResults = { [Action in keyof typeof bridgeResults]: z.output<(typeof bridgeResults)[Action]> };
type ResultParser<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };
const accountParsers: { [Action in keyof AccountResults]: ResultParser<AccountResults[Action]> } = accountResults;
const integrationParsers: { [Action in keyof IntegrationResults]: ResultParser<IntegrationResults[Action]> } = integrationResults;
const accessParsers: { [Action in keyof AccessResults]: ResultParser<AccessResults[Action]> } = accessResults;
const syncParsers: { [Action in keyof SyncResults]: ResultParser<SyncResults[Action]> } = syncResults;
const oauthParsers: { [Action in keyof OAuthResults]: ResultParser<OAuthResults[Action]> } = oauthResults;
const bridgeParsers: { [Action in keyof BridgeResults]: ResultParser<BridgeResults[Action]> } = bridgeResults;
const workflowParsers: { [Action in keyof WorkflowResults]: ResultParser<WorkflowResults[Action]> } = workflowResults;
const workflowResponse = z.union([z.strictObject({ value: z.unknown() }), z.strictObject({ problem: workflowFailureSchema })]);

type StoreMethods = {
  [Type in keyof typeof resultSchemas]: (value: Omit<Extract<StoreCommand, { type: Type }>, 'type'>) =>
    Promise<z.output<typeof resultSchemas[Type]>>;
};
export interface ExternalStore extends Omit<StoreMethods, 'readInstance' | 'readTransport'> {
  readInstance(): Promise<ExternalInstance>;
  readTransport(): ReturnType<StoreMethods['readTransport']>;
  access<Action extends AccessCommand['action']>(input: AccessCommand & { action: Action }):
    Promise<AccessResults[Action]>;
  account<Action extends AccountCommand['action']>(input: AccountCommand & { action: Action }):
    Promise<AccountResults[Action]>;
  integration<Action extends IntegrationCommand['action']>(input: IntegrationCommand & { action: Action }):
    Promise<IntegrationResults[Action]>;
  oauth<Action extends OAuthCommand['action']>(input: OAuthCommand & { action: Action }):
    Promise<OAuthResults[Action]>;
  gitSync<Action extends SyncCommand['action']>(input: SyncCommand & { action: Action }): Promise<SyncResults[Action]>;
  bridge<Action extends BridgeCommand['action']>(input: BridgeCommand & { action: Action }): Promise<BridgeResults[Action]>;
  workflow<Action extends WorkflowCommand['action']>(input: WorkflowCommand & { action: Action }): Promise<WorkflowResults[Action]>;
  close(): Promise<void>;
}

export function openExternalStore(config: ExternalStartConfiguration): Promise<ExternalStore> {
  return openStore(config);
}

export function openLocalGitStore(workspaceRoot: string): Promise<ExternalStore> {
  return openStore({ mode: 'local-git', workspaceRoot });
}

async function openStore(config: z.infer<typeof storeConfigurationSchema>): Promise<ExternalStore> {
  const entry = import.meta.url.endsWith('.ts') ? './store-worker-entry.mjs' : './store-worker.js';
  const worker = new Worker(new URL(entry, import.meta.url), {
    execArgv: [], workerData: config, stdout: true, stderr: true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: DesignError) => void }>();
  let nextId = 0;
  let failure: DesignError | undefined;
  let closing = false;
  let exited = false;

  function fail(error: DesignError): void {
    failure ??= error;
    for (const request of pending.values()) request.reject(failure);
    pending.clear();
  }

  const stopped = new Promise<void>(resolve => {
    worker.once('exit', code => {
      exited = true;
      if (code !== 0 || !closing || pending.size > 0) fail(externalError('external_store_unavailable'));
      resolve();
    });
  });

  const ready = new Promise<void>((resolve, reject) => {
    worker.on('message', (raw: unknown) => {
      const parsed = responseSchema.safeParse(raw);
      if (!parsed.success) {
        fail(externalError('external_store_unavailable'));
        void worker.terminate();
        return;
      }
      const response = parsed.data;
      if (response.type === 'ready') resolve();
      else if (response.type === 'failure') fail(externalError(response.code));
      else {
        const request = pending.get(response.id);
        pending.delete(response.id);
        if (response.type === 'requestFailure') request?.reject(externalError(response.code));
        else request?.resolve(response.value);
      }
    });
    worker.once('error', () => fail(externalError('external_store_unavailable')));
    void stopped.then(() => reject(failure ?? externalError('external_store_unavailable')));
  });
  await ready;

  function call<T>(command: StoreCommand, schema: ResultParser<T>): Promise<T> {
    if (closing || failure) return Promise.reject(failure ?? externalError('external_store_unavailable'));
    if (pending.size >= EXTERNAL_QUEUE_LIMIT) return Promise.reject(externalError('external_queue_full'));
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve: value => {
        const parsed = schema.safeParse(value);
        if (parsed.success) resolve(parsed.data);
        else reject(externalError('external_store_unavailable'));
      }, reject });
      worker.postMessage({ id, command });
    });
  }

  function access<Action extends AccessCommand['action']>(input: AccessCommand & { action: Action }) {
    return call<AccessResults[Action]>({ type: 'access', input }, accessParsers[input.action]);
  }

  function account<Action extends AccountCommand['action']>(input: AccountCommand & { action: Action }) {
    return call<AccountResults[Action]>({ type: 'account', input }, accountParsers[input.action]);
  }

  function integration<Action extends IntegrationCommand['action']>(input: IntegrationCommand & { action: Action }) {
    return call<IntegrationResults[Action]>({ type: 'integration', input }, integrationParsers[input.action]);
  }

  function oauth<Action extends OAuthCommand['action']>(input: OAuthCommand & { action: Action }) {
    return call<OAuthResults[Action]>({ type: 'oauth', input }, oauthParsers[input.action]);
  }

  function gitSync<Action extends SyncCommand['action']>(input: SyncCommand & { action: Action }) {
    return call<SyncResults[Action]>({ type: 'gitSync', input }, syncParsers[input.action]);
  }

  function bridge<Action extends BridgeCommand['action']>(input: BridgeCommand & { action: Action }) {
    return call<BridgeResults[Action]>({ type: 'bridge', input }, bridgeParsers[input.action]);
  }

  async function workflow<Action extends WorkflowCommand['action']>(input: WorkflowCommand & { action: Action }) {
    const response = await call({ type: 'workflow', input }, workflowResponse);
    if ('problem' in response) throw new DesignError(response.problem.code, response.problem.message, response.problem.details);
    const parsed = workflowParsers[input.action].safeParse(response.value);
    if (!parsed.success) throw externalError('external_store_unavailable');
    return parsed.data;
  }

  return {
    readInstance: () => call({ type: 'readInstance' }, resultSchemas.readInstance),
    readTransport: () => call({ type: 'readTransport' }, resultSchemas.readTransport),
    configure: input => call({ ...input, type: 'configure' }, resultSchemas.configure),
    bootstrap: input => call({ ...input, type: 'bootstrap' }, resultSchemas.bootstrap),
    beginLogin: input => call({ ...input, type: 'beginLogin' }, resultSchemas.beginLogin),
    recordLoginFailure: input => call({ ...input, type: 'recordLoginFailure' }, resultSchemas.recordLoginFailure),
    createSession: input => call({ ...input, type: 'createSession' }, resultSchemas.createSession),
    readSession: input => call({ ...input, type: 'readSession' }, resultSchemas.readSession),
    touchSession: input => call({ ...input, type: 'touchSession' }, resultSchemas.touchSession),
    revokeSession: input => call({ ...input, type: 'revokeSession' }, resultSchemas.revokeSession),
    access,
    account,
    integration,
    oauth,
    gitSync,
    bridge,
    workflow,
    async close() {
      if (!closing && !exited) {
        closing = true;
        worker.postMessage({ type: 'close' });
      }
      await stopped;
      if (failure) throw failure;
    },
  };
}
