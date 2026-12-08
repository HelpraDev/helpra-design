import path from 'node:path';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import type { UpdateMode } from '../../contracts/application-update.js';
import { DesignError } from '../../contracts/design-error.js';
import { externalError, type ExternalInstance, type ExternalOrigins, type ExternalStartConfiguration,
  type ExternalTlsMode, type ExternalTransportConfiguration } from '../../contracts/external.js';
import { validateOrigin, validateOrigins } from '../../contracts/origins.js';
import { externalWorkspace } from '../../project/design-workspace.js';
import { readUpdateMode } from '../application-update.js';
import { externalEmail } from './accounts.js';
import type { ExternalPrompts } from './prompts.js';

const adminOptions = { 'state-dir': { type: 'string' }, 'bootstrap-admin-file': { type: 'string' } } as const;
const options = {
  ...adminOptions,
  external: { type: 'boolean' },
  'update-mode': { type: 'string' },
  'public-origin': { type: 'string' },
  'preview-origin': { type: 'string' },
  'tls-mode': { type: 'string' },
  'tls-cert-file': { type: 'string' },
  'tls-key-file': { type: 'string' },
  'acme-email': { type: 'string' },
  'accept-acme-terms': { type: 'boolean' },
  'proxy-control-port': { type: 'string' },
  'proxy-preview-port': { type: 'string' },
  'proxy-client-ip': { type: 'string' },
} as const;

function invalid(message: string): never {
  throw new DesignError('invalid_input', message);
}

function normalizeOrigin(input: string): string {
  const url = URL.parse(input);
  if (!url || !/^https:\/\/[^/?#\\@\s\p{Cc}]+\/?$/iu.test(input)) {
    invalid('External origins must be HTTPS origins without credentials, paths, queries or fragments.');
  }
  validateOrigin(url.origin, 'external');
  return url.origin;
}

function defaultPreview(origin: string): string {
  return `https://preview.${new URL(origin).host}`;
}

export function parseOrigins(publicOrigin: string, previewOrigin?: string): ExternalOrigins;
export function parseOrigins(publicOrigin?: string, previewOrigin?: string): ExternalOrigins | undefined;
export function parseOrigins(publicOrigin?: string, previewOrigin?: string): ExternalOrigins | undefined {
  if (publicOrigin === undefined) {
    if (previewOrigin !== undefined) invalid('--preview-origin requires --public-origin.');
    return;
  }
  const controlOrigin = normalizeOrigin(publicOrigin);
  const origins = {
    controlOrigin, previewOrigin: normalizeOrigin(previewOrigin ?? defaultPreview(controlOrigin)),
    derivedPreview: previewOrigin === undefined,
  };
  validateOrigins(origins, 'external');
  return origins;
}

export function parseOptions<Options extends ParseArgsOptionsConfig>(args: string[], allowed: Options) {
  try {
    const parsed = parseArgs({ args, options: allowed, allowPositionals: true, tokens: true });
    const flags = parsed.tokens.filter(token => token.kind === 'option').map(token => token.name);
    if (new Set(flags).size === flags.length) return parsed;
  } catch { /* Node's parser can include credential values in its errors. */ }
  invalid('Invalid external options. See helpra-design --help for usage.');
}

function filePath(value?: string): string | undefined {
  if (value === undefined) return;
  if (!value.trim() || /\p{Cc}/u.test(value)) invalid('External file and directory options require a path.');
  return path.resolve(value);
}

export function proxyPort(value?: string): number | undefined {
  if (value === undefined) return;
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < 1 || number > 65535) invalid('Proxy listener ports must be from 1 to 65535.');
  return number;
}

function tlsMode(value?: string): ExternalTlsMode | undefined {
  if (value === undefined || value === 'proxy' || value === 'pem' || value === 'acme') return value;
  invalid('Choose proxy, pem or acme for --tls-mode.');
}

interface TransportInput {
  mode?: ExternalTlsMode;
  controlPort?: number;
  previewPort?: number;
  trustProxyClientIp?: boolean;
  certFile?: string;
  keyFile?: string;
  acmeEmail?: string;
  acceptAcmeTerms?: boolean;
}

export interface ExternalStartOptions extends ExternalStartConfiguration {
  adminFile?: string;
  transport?: TransportInput;
  updateMode?: UpdateMode;
}

export function parseExternalStart(args: string[]): ExternalStartOptions {
  const { values, positionals } = parseOptions(args, options);
  if (!values.external || positionals.length > 1 || positionals[0] !== undefined && positionals[0] !== 'start') {
    invalid('--external is only available for the start command.');
  }
  const updateMode = values['update-mode'] === undefined ? undefined : readUpdateMode(values['update-mode']);
  const origins = parseOrigins(values['public-origin'], values['preview-origin']);
  const adminFile = filePath(values['bootstrap-admin-file']);
  const stateDir = externalWorkspace(filePath(values['state-dir'])).state;
  const proxyIp = values['proxy-client-ip'];
  if (proxyIp !== undefined && proxyIp !== 'socket' && proxyIp !== 'x-real-ip') {
    invalid('Choose socket or x-real-ip for --proxy-client-ip.');
  }
  const transport = {
    mode: tlsMode(values['tls-mode']),
    controlPort: proxyPort(values['proxy-control-port']),
    previewPort: proxyPort(values['proxy-preview-port']),
    trustProxyClientIp: proxyIp === undefined ? undefined : proxyIp === 'x-real-ip',
    certFile: filePath(values['tls-cert-file']),
    keyFile: filePath(values['tls-key-file']),
    acmeEmail: values['acme-email'],
    acceptAcmeTerms: values['accept-acme-terms'],
  };
  if (transport.mode) assertModeOptions(transport.mode, transport);
  return { mode: 'external', stateDir, ...(origins ? { origins } : {}), ...(adminFile ? { adminFile } : {}),
    ...(updateMode ? { updateMode } : {}),
    ...(Object.values(transport).some(value => value !== undefined) ? { transport } : {}) };
}

export function parseExternalAdmin(args: string[]): Pick<ExternalStartOptions, 'stateDir' | 'adminFile'> & { action: 'init' | 'recover' | 'rotate-key' } {
  const { values, positionals } = parseOptions(args, adminOptions);
  const action = positionals[1];
  if (positionals.length !== 2 || positionals[0] !== 'admin' || action !== 'init' && action !== 'recover' && action !== 'rotate-key' ||
      action !== 'init' && values['bootstrap-admin-file'] !== undefined) {
    invalid('Use helpra-design admin init, admin recover or admin rotate-key [--state-dir DIR].');
  }
  return { action, stateDir: externalWorkspace(filePath(values['state-dir'])).state, adminFile: filePath(values['bootstrap-admin-file']) };
}

function assertModeOptions(mode: ExternalTlsMode, input: TransportInput): void {
  if (mode !== 'proxy' && [input.controlPort, input.previewPort, input.trustProxyClientIp].some(value => value !== undefined) ||
      mode !== 'pem' && (input.certFile || input.keyFile) ||
      mode !== 'acme' && (input.acmeEmail !== undefined || input.acceptAcmeTerms !== undefined)) {
    invalid('TLS options must match the selected mode.');
  }
}

export async function resolveExternalOrigins(instance: ExternalInstance, prompts?: ExternalPrompts): Promise<ExternalOrigins> {
  if (instance.controlOrigin && instance.previewOrigin) {
    return { controlOrigin: instance.controlOrigin, previewOrigin: instance.previewOrigin, derivedPreview: false };
  }
  if (!prompts) throw externalError('external_setup_incomplete');
  const control = normalizeOrigin(await prompts.ask('Public HTTPS origin: '));
  const suggested = defaultPreview(control);
  const preview = await prompts.ask(`Preview HTTPS origin [${suggested}]: `);
  return parseOrigins(control, preview || undefined);
}

type ProxyTransport = Extract<ExternalTransportConfiguration, { mode: 'proxy' }>;

export function proxyTransport(input: TransportInput, previous?: ProxyTransport): ProxyTransport {
  const controlPort = input.controlPort ?? previous?.controlPort ?? 4310;
  const previewPort = input.previewPort ?? previous?.previewPort ?? 4311;
  if (controlPort === previewPort) throw externalError('external_transport_conflict');
  return { mode: 'proxy', controlPort, previewPort, trustProxyClientIp: input.trustProxyClientIp ?? previous?.trustProxyClientIp ?? false };
}

export async function resolveExternalTransport(
  origins: ExternalOrigins, saved: ExternalTransportConfiguration | null, input: TransportInput = {}, prompts?: ExternalPrompts,
): Promise<ExternalTransportConfiguration> {
  const mode = input.mode ?? saved?.mode ?? (prompts && tlsMode((await prompts.ask('TLS (proxy / pem / acme) [acme]: ')) || 'acme'));
  if (!mode) throw externalError('external_setup_incomplete');
  assertModeOptions(mode, input);
  if (mode === 'proxy') {
    const previous = saved?.mode === mode ? saved : undefined;
    return proxyTransport(input, previous);
  }
  if (new URL(origins.controlOrigin).port !== new URL(origins.previewOrigin).port) throw externalError('external_transport_conflict');
  if (mode === 'pem') {
    const previous = saved?.mode === mode ? saved : undefined;
    const certFile = input.certFile ?? previous?.certFile ?? (prompts && filePath(await prompts.ask('Certificate chain PEM: ')));
    const keyFile = input.keyFile ?? previous?.keyFile ?? (prompts && filePath(await prompts.ask('Private key PEM: ')));
    if (!certFile || !keyFile) invalid('Set --tls-cert-file and --tls-key-file for PEM mode.');
    return { mode, certFile, keyFile };
  }
  const previousEmail = saved?.mode === mode ? saved.email : undefined;
  const email = externalEmail(input.acmeEmail ?? previousEmail ?? (prompts ? await prompts.ask('ACME contact email: ') : ''));
  if (!email) invalid('Provide a valid --acme-email for ACME.');
  if (!previousEmail && !input.acceptAcmeTerms) {
    const accepted = await prompts?.ask('Request certificates from Let’s Encrypt and accept its terms at https://letsencrypt.org/repository/ [y/N]: ');
    if (!/^y(?:es)?$/i.test(accepted ?? '')) invalid('Accept the Let’s Encrypt terms with --accept-acme-terms to use ACME.');
  }
  return { mode, email: email.key };
}
