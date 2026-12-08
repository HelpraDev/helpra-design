import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, type LaunchOptions } from '@playwright/test';
import type { ExternalTransportConfiguration } from '../../src/contracts/external.js';
import type { OperationName, OperationOutput } from '../../src/contracts/operations.js';
import type { ProjectCapabilities } from '../../src/contracts/external-access.js';
import { createDemoProject } from '../../src/project/demo.js';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { manifestSchema } from '../../src/contracts/project.js';
import { initializeExternalAdmin } from '../../src/service/external/bootstrap.js';
import { createExternalHttp } from '../../src/service/external/control-http.js';
import { createExternalEditor } from '../../src/service/external/editor.js';
import { browserSecret } from '../../src/service/external/csrf.js';
import { secretDigest } from '../../src/service/external/sessions.js';
import { openExternalStore } from '../../src/service/external/store.js';
import type { IntegrationNetwork } from '../../src/service/external/integrations/network.js';
import type { MailSender } from '../../src/service/external/mail-outbox.js';
import type { Channel, Scope } from '../../src/service/external/subjects.js';
import type { ApplicationUpdates } from '../../src/service/application-update.js';
import type { ExternalHttpTimeouts } from '../../src/service/external/http-transport.js';
import { startExternalTransport } from '../../src/service/external/tls.js';
import { findSystemChromium } from '../../src/render/system-chromium.js';
import { launchReplayChromium } from '../../src/render/replay-chromium.js';
import { admin, controlHost, freePort, makeTestAuthority, previewHost, request, writeAdminFixture } from './external-network.js';

export const fixtureRoles = ['admin', 'designer', 'client', 'developer', 'reviewer'] as const;
export type FixtureRole = typeof fixtureRoles[number];
export const fixtureEmail = (role: FixtureRole) => role === 'admin' ? admin.email : `${role}@example.test`;
const scopes: Scope[] = ['read', 'edit', 'review', 'export', 'admin'];

interface FixtureOptions {
  tls?: boolean; mailSender?: MailSender; candidateCount?: number; integrationNetwork?: IntegrationNetwork;
  updates?: ApplicationUpdates; timeouts?: ExternalHttpTimeouts;
  beforeReplayLaunch?(): Promise<void>;
  prepareProject?(root: string): Promise<void>;
  beforeEditor?(store: Awaited<ReturnType<typeof openExternalStore>>): void;
  observeControlRequest?(request: IncomingMessage, response: ServerResponse): void;
}

async function closeInOrder(...steps: (() => void | Promise<void>)[]): Promise<void> {
  const errors: unknown[] = [];
  for (const close of steps) {
    try { await close(); }
    catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Multiple external fixture resources failed to close');
}

async function rollback(error: unknown, ...steps: Parameters<typeof closeInOrder>): Promise<never> {
  const errors = [error];
  try { await closeInOrder(...steps); }
  catch (cleanupError) { errors.push(cleanupError); }
  if (errors.length > 1) throw new AggregateError(errors, 'External fixture startup and cleanup failed', { cause: error });
  throw error;
}

export async function externalEditorFixture(options: FixtureOptions = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-ext-editor-'));
  try { return await startFixture(directory, options); }
  catch (error) { return rollback(error, () => rm(directory, { force: true, recursive: true })); }
}

async function startFixture(directory: string, { tls = false, mailSender, candidateCount = 0, integrationNetwork,
  updates, timeouts, beforeReplayLaunch, beforeEditor, observeControlRequest, prepareProject }: FixtureOptions) {
  const stateDir = path.join(directory, 'state');
  const [controlPort, previewPort] = await Promise.all([freePort(), freePort()]);
  const controlOrigin = `https://${controlHost}${tls ? ':' + controlPort : ''}`;
  const previewOrigin = `https://${previewHost}${tls ? ':' + controlPort : ''}`;
  const origins = { controlOrigin, previewOrigin, derivedPreview: true };
  const memberIds = { admin: '', designer: randomUUID(), client: randomUUID(), developer: randomUUID(), reviewer: randomUUID() };
  const bootstrap = await openExternalStore({ mode: 'external', stateDir, origins });
  try {
    await initializeExternalAdmin(bootstrap, { required: true, adminFile: await writeAdminFixture(directory),
      signal: new AbortController().signal });
  } catch (error) { return rollback(error, () => bootstrap.close()); }
  await bootstrap.close();
  const database = new DatabaseSync(path.join(stateDir, externalStateFiles.database));
  try {
    memberIds.admin = String(database.prepare("SELECT id FROM users WHERE global_role = 'Admin'").get()?.id);
    for (const role of fixtureRoles.filter(role => role !== 'admin')) {
      const email = fixtureEmail(role);
      database.prepare(`INSERT INTO users (id, name, email_display, email_key, password_record, global_role, default_project_role, created_at)
        SELECT ?, ?, ?, ?, password_record, 'Member', ?, ? FROM users WHERE id = ?`).run(
        memberIds[role], role, email, email, role === 'reviewer' ? 'client' : role, Date.now(), memberIds.admin);
    }
    if (candidateCount) {
      const insert = database.prepare(`INSERT INTO users (id, name, email_display, email_key, password_record, global_role, default_project_role, created_at)
        SELECT ?, ?, ?, ?, password_record, 'Member', 'developer', ? FROM users WHERE id = ?`);
      for (let index = 1; index <= candidateCount; index++) {
        const name = `Саша ${String(index).padStart(2, '0')}`;
        const email = `candidate-${index}@example.test`;
        insert.run(randomUUID(), name, email, email, Date.now(), memberIds.admin);
      }
    }
  } catch (error) { return rollback(error, () => database.close()); }
  database.close();

  const authority = tls ? await makeTestAuthority(directory) : undefined;
  const certificate = await authority?.issue();
  const config: ExternalTransportConfiguration = certificate
    ? { mode: 'pem', certFile: certificate.cert, keyFile: certificate.key }
    : { mode: 'proxy', controlPort, previewPort, trustProxyClientIp: false };
  const browserArgs = ['--no-proxy-server', `--host-resolver-rules=MAP ${controlHost} 127.0.0.1,MAP ${previewHost} 127.0.0.1`,
    ...(certificate ? [`--ignore-certificate-errors-spki-list=${certificate.spki}`] : [])];
  async function launchBrowser(options?: Pick<LaunchOptions, 'ignoreDefaultArgs'>) {
    const executablePath = await findSystemChromium();
    const args = browserArgs;
    return executablePath ? chromium.launch({ ...options, args, executablePath }).catch(() => chromium.launch({ ...options, args })) :
      chromium.launch({ ...options, args });
  }
  const bearerClaims = new Map<string, { userId: string; authEpoch: number; audience: Channel; scopes: Scope[] }>();
  async function start() {
    const store = await openExternalStore({ mode: 'external', stateDir, origins });
    let editor: Awaited<ReturnType<typeof createExternalEditor>> | undefined;
    let http: ReturnType<typeof createExternalHttp> | undefined;
    try {
      beforeEditor?.(store);
      editor = await createExternalEditor({ origins, store, stateDir, launchReplay: async () => {
        await beforeReplayLaunch?.();
        return launchReplayChromium(browserArgs);
      }, updates,
        issuer: async (digest, audience) => {
          const claim = bearerClaims.get(digest);
          return claim?.audience === audience ? claim : null;
        } });
      http = createExternalHttp({ config, store, origins, editor, mailSender, integrationNetwork, health: () => undefined });
      const control = http.control;
      const transport = await startExternalTransport({ ...http, control(request, response) {
        observeControlRequest?.(request, response);
        return control(request, response);
      }, config, origins, stateDir, timeouts, bindHost: '127.0.0.1',
        signal: new AbortController().signal, probe: async () => null });
      return { store, editor, http, transport };
    } catch (error) {
      return rollback(error, () => http?.close(), () => editor?.close(), () => store.close());
    }
  }
  let running = await start();
  const { editor, store } = running;
  let stopped: Promise<void> | undefined;
  const stop = () => stopped ??= closeInOrder(
    () => running.transport.close(), () => running.http.close(), () => running.editor.close(), () => running.store.close(),
  );
  async function restart() {
    await stop();
    running = await start();
    stopped = undefined;
  }
  const close = () => closeInOrder(stop, () => rm(directory, { force: true, recursive: true }));

  async function project(slug: string) {
    const root = path.join(editor.workspace.workspaceRoot, 'projects', slug);
    await createDemoProject(root);
    await prepareProject?.(root);
    const manifestPath = path.join(root, 'design.manifest.json');
    const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')) as unknown);
    await writeFile(manifestPath, JSON.stringify({ ...manifest, name: slug }));
    const copy = await editor.workspace.openProject({ rootPath: root });
    await store.access({ action: 'registerCopy', workingCopyId: copy.workingCopyId, portableProjectId: copy.projectId,
      name: slug, managedLocator: 'projects/' + slug });
    const row = (await store.access({ action: 'listTargets', userId: memberIds.admin })).find(target => target.workingCopyId === copy.workingCopyId);
    if (!row) throw new Error('Fixture copy is unregistered');
    return { ...copy, projectKey: row.projectKey };
  }

  try {
    const a = await project('project-alpha');
    const b = await project('project-beta');
    await store.access({ action: 'saveRole', roleId: 'approval-reviewer', name: 'Approval reviewer',
      permissions: ['comments.read', 'approvals.set_status'], version: null, now: Date.now() });
    for (const role of fixtureRoles.filter(role => role !== 'admin')) {
      await store.access({ action: 'setMembership', projectKey: a.projectKey, userId: memberIds[role], expectedVersion: null,
        overrideRole: role === 'reviewer' ? 'approval-reviewer' : null });
    }
    await store.access({ action: 'setMembership', projectKey: b.projectKey, userId: memberIds.designer, expectedVersion: null, overrideRole: 'developer' });

    async function session(role: FixtureRole) {
      const secret = browserSecret(), digest = secretDigest(secret);
      const csrfToken = browserSecret();
      const value = await running.store.createSession({ credential: { id: memberIds[role], epoch: 1 }, emailKey: fixtureEmail(role),
        digest, csrfToken, now: Date.now() });
      if (!value) throw new Error('Fixture session is unavailable');
      return { digest, headers: { Cookie: `__Host-hd_ext_session=${secret}`, 'X-CSRF-Token': csrfToken, Origin: controlOrigin } };
    }
    function bearer(role: FixtureRole, audience: Channel = 'mcp', allowed = scopes) {
      const token = browserSecret(), digest = secretDigest(token);
      bearerClaims.set(digest, { userId: memberIds[role], authEpoch: 1, scopes: allowed, audience });
      return { headers: { Authorization: `Bearer ${token}` }, revoke: () => bearerClaims.delete(digest) };
    }
    function wire(target: string, headers: OutgoingHttpHeaders, method: string, body?: string, frame = false, signal?: AbortSignal) {
      const host = frame ? previewHost : controlHost;
      return request(frame && !tls ? previewPort : controlPort, {
        method, path: target, ca: authority?.ca, servername: tls ? host : undefined, timeout: 25_000,
        headers: { Host: tls ? `${host}:${controlPort}` : host, ...headers },
        body, signal,
      });
    }
    function raw(target: string, headers: OutgoingHttpHeaders = {}, method = 'GET', body?: unknown, frame = false, signal?: AbortSignal) {
      return wire(target, { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        method, body === undefined ? undefined : JSON.stringify(body), frame, signal);
    }
    function form(target: string, body: URLSearchParams, headers: OutgoingHttpHeaders = {}) {
      return wire(target, { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, 'POST', body.toString());
    }
    function op(name: OperationName, input: unknown, headers: OutgoingHttpHeaders, signal?: AbortSignal) {
      return raw('/api/operations/' + name, headers, 'POST', input, false, signal);
    }
    async function success<N extends OperationName>(name: N, input: unknown, headers: OutgoingHttpHeaders) {
      const response = await op(name, input, headers);
      const result = JSON.parse(response.body) as { ok: boolean; data?: OperationOutput<N> };
      if (response.status !== 200 || !result.ok || !result.data) throw new Error(`${name}: ${response.status} ${response.body.slice(0, 400)}`);
      return result.data;
    }
    async function capabilities(projectKey: string, headers: OutgoingHttpHeaders): Promise<ProjectCapabilities> {
      const response = await raw(`/api/external/projects/${projectKey}/capabilities`, headers);
      if (response.status !== 200) throw new Error('Fixture capabilities are unavailable');
      return (JSON.parse(response.body) as { data: ProjectCapabilities }).data;
    }
    return { get editor() { return running.editor; }, get store() { return running.store; },
      a, b, directory, stateDir, controlPort, controlOrigin, previewOrigin, controlCa: authority?.ca, memberIds, launchBrowser, session, bearer,
      raw, form, op, success, capabilities, stop, restart, close };
  } catch (error) { return rollback(error, stop); }
}

export type ExternalEditorFixture = Awaited<ReturnType<typeof externalEditorFixture>>;
