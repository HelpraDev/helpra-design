import '../application-slot-lease.js';
import { DesignError } from '../../contracts/design-error.js';
import { externalError } from '../../contracts/external.js';
import { externalEmail, isNewExternalPassword, requireEmail } from './accounts.js';
import { hashExternalPassword } from './passwords.js';
import { initializeExternalAdmin } from './bootstrap.js';
import { resolveExternalOrigins, resolveExternalTransport, type ExternalStartOptions } from './config.js';
import type { createExternalHttp } from './control-http.js';
import { terminalPrompts } from './prompts.js';
import { openExternalStore, type ExternalStore } from './store.js';
import type { startExternalTransport } from './tls.js';
import type { createExternalEditor } from './editor.js';
import { announceApplicationReady, readUpdateMode } from '../application-update.js';
import { startInstalledApplication, startupUpdates } from '../installed-application.js';
import { prepareExternalState } from './private-storage.js';

async function untilSignal<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try { return await operation(controller.signal); }
  finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

function promptsIfTerminal(signal: AbortSignal) {
  return process.stdin.isTTY && process.stderr.isTTY ? terminalPrompts(signal) : undefined;
}

export async function runExternal(options: ExternalStartOptions, args?: readonly string[]): Promise<void> {
  const { stateDir, origins: suppliedOrigins, adminFile } = options;
  const mode = options.updateMode ?? readUpdateMode();
  if (args && mode === 'self_update' && await startInstalledApplication(await prepareExternalState(stateDir), mode, { entry: 'cli', args })) return;
  return untilSignal(async signal => {
    const store = await openExternalStore({ mode: 'external', stateDir, origins: suppliedOrigins });
    let transport: Awaited<ReturnType<typeof startExternalTransport>> | undefined;
    let http: ReturnType<typeof createExternalHttp> | undefined;
    let editor: Awaited<ReturnType<typeof createExternalEditor>> | undefined;
    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      try { await transport?.close(); }
      finally { await http?.close(); try { await editor?.close(); } finally { await store.close(); } }
    })();
    try {
      const instance = await store.readInstance();
      const saved = await store.readTransport();
      const prompts = (!saved || instance.adminBootstrappedAt === null && !adminFile) ? promptsIfTerminal(signal) : undefined;
      const { origins, config } = await (async () => {
        try {
          const origins = await resolveExternalOrigins(instance, prompts);
          const config = await resolveExternalTransport(origins, saved, options.transport, prompts);
          await store.configure({ origins, transport: config });
          await initializeExternalAdmin(store, { adminFile, prompts, signal, required: false });
          return { origins, config };
        } finally { prompts?.close(); }
      })();
      if (signal.aborted) throw externalError('external_setup_interrupted');
      const [{ createExternalEditor }, { createExternalHttp }, { startExternalTransport }] = await Promise.all([
        import('./editor.js'), import('./control-http.js'), import('./tls.js'),
      ]);
      const updates = startupUpdates(stateDir, mode, args && (() => {
        if (closing || signal.aborted || !transport) throw new DesignError('update_unavailable', 'The external service is closing.');
        return { launch: { entry: 'cli', args }, close };
      }));
      editor = await createExternalEditor({ origins, store, stateDir, updates });
      http = createExternalHttp({ origins, store, config, editor, health: () => transport?.health() });
      transport = await startExternalTransport({ ...http, origins, config, stateDir, signal });
      if (signal.aborted) throw externalError('external_setup_interrupted');
      const { controlOrigin, previewOrigin } = origins;
      const proxy = config.mode === 'proxy' ? { upstreams: {
        control: `http://127.0.0.1:${config.controlPort}`, preview: `http://127.0.0.1:${config.previewPort}`,
      } } : {};
      process.stdout.write(JSON.stringify({ event: 'ready', service: 'helpra-design', mode: 'external',
        controlOrigin, previewOrigin, tlsMode: config.mode, ...proxy }) + '\n');
      announceApplicationReady();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    } finally { await close(); }
  });
}

export async function runExternalAdminInit(options: Pick<ExternalStartOptions, 'stateDir' | 'adminFile'>): Promise<void> {
  return untilSignal(async signal => {
    const store = await openExternalStore({ mode: 'external', stateDir: options.stateDir });
    const prompts = options.adminFile ? undefined : promptsIfTerminal(signal);
    try {
      await initializeExternalAdmin(store, { adminFile: options.adminFile, prompts, signal, required: true });
      process.stdout.write(JSON.stringify({ event: 'instance_bootstrapped', service: 'helpra-design', mode: 'external' }) + '\n');
    } finally { prompts?.close(); await store.close(); }
  });
}

export async function runExternalAdminRecovery(options: Pick<ExternalStartOptions, 'stateDir'>): Promise<void> {
  return untilSignal(async signal => {
    const prompts = promptsIfTerminal(signal);
    if (!prompts) throw new DesignError('forbidden', 'Admin recovery requires a local interactive terminal.');
    let store: ExternalStore | undefined;
    try {
      store = await openExternalStore({ mode: 'external', stateDir: options.stateDir });
      const instance = await store.readInstance();
      if (instance.adminBootstrappedAt === null) throw new DesignError('missing_reference', 'This instance has no Admin yet.');
      const previous = requireEmail(await prompts.ask('Current Admin email: '));
      const email = requireEmail(await prompts.ask('Recovery email: '));
      const password = await prompts.ask('New password: ', true);
      if (!isNewExternalPassword(password) || password !== await prompts.ask('Repeat new password: ', true)) {
        throw externalError('external_admin_input');
      }
      const confirmation = externalEmail(await prompts.ask('Repeat the current Admin email to revoke all existing access: '));
      if (signal.aborted || confirmation?.key !== previous.key) throw externalError('external_setup_interrupted');
      const passwordRecord = await hashExternalPassword(password);
      if (signal.aborted) throw externalError('external_setup_interrupted');
      const result = await store.account({ action: 'recoverAdminLocally', oldEmailKey: previous.key, email, passwordRecord, now: Date.now() });
      if (result !== 'saved') throw new DesignError('account_conflict', 'The Admin or recovery email is unavailable.');
      process.stdout.write(JSON.stringify({ event: 'external_admin_recovered', service: 'helpra-design' }) + '\n');
    } finally { prompts.close(); await store?.close(); }
  });
}

export async function runExternalKeyRotation(stateDir: string): Promise<void> {
  return untilSignal(async signal => {
    const store = await openExternalStore({ mode: 'external', stateDir });
    try {
      while (!signal.aborted) {
        if (await store.integration({ action: 'rotateKey' }) === 'complete') {
          process.stdout.write(JSON.stringify({ event: 'external_key_rotated', service: 'helpra-design' }) + '\n');
          return;
        }
      }
      throw externalError('external_setup_interrupted');
    } finally { await store.close(); }
  });
}
