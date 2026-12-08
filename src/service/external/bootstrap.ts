import { externalError } from '../../contracts/external.js';
import { externalAdminInputSchema } from './accounts.js';
import { hashExternalPassword } from './passwords.js';
import { readPrivateFile } from './private-storage.js';
import type { ExternalPrompts } from './prompts.js';
import type { ExternalStore } from './store.js';

async function readAdminFile(filename: string): Promise<unknown> {
  try {
    const contents = await readPrivateFile(filename, 8192);
    if (contents) return JSON.parse(contents) as unknown;
  } catch { /* Avoid putting secret values or operator paths in the CLI response. */ }
  throw externalError('external_admin_file');
}

async function readAdminPrompts(prompts: ExternalPrompts): Promise<unknown> {
  const email = await prompts.ask('First Admin email: ');
  const name = await prompts.ask('First Admin name: ');
  const password = await prompts.ask('First Admin password (at least 12 characters): ', true);
  const confirmation = await prompts.ask('Repeat password: ', true);
  if (password !== confirmation) throw externalError('external_admin_input');
  return { email, name, password };
}

export async function initializeExternalAdmin(
  store: ExternalStore, options: { adminFile?: string; prompts?: ExternalPrompts; required: boolean; signal: AbortSignal },
): Promise<void> {
  const instance = await store.readInstance();
  if (instance.adminBootstrappedAt !== null) {
    if (options.required) throw externalError('external_admin_exists');
    return;
  }
  const { adminFile, prompts } = options;
  if (!adminFile && !prompts) throw externalError('external_admin_required');
  const input = await (adminFile ? readAdminFile(adminFile) : prompts && readAdminPrompts(prompts));
  const parsed = externalAdminInputSchema.safeParse(input);
  if (!parsed.success) throw externalError(adminFile ? 'external_admin_file' : 'external_admin_input');
  const { name, email, password } = parsed.data;
  const passwordRecord = await hashExternalPassword(password);
  if (options.signal.aborted) throw externalError('external_setup_interrupted');
  await store.bootstrap({ name, emailDisplay: email.display, emailKey: email.key, passwordRecord });
}
