import { AsyncLocalStorage } from 'node:async_hooks';
import { METHODS, type IncomingMessage, type ServerResponse } from 'node:http';
import { updateApplyPath, updateStatusPath } from '../../contracts/application-update.js';
import { editorEventPath } from '../../contracts/external-editor-events.js';
import { externalIntegrationApi, gitImportPath, gitSyncErrorSchema } from '../../contracts/external-integrations.js';
import { operationSchemas } from '../../contracts/operations.js';

const methods = new Set(METHODS);
const fixedPaths = new Set([
  '/', '/login', '/invite', '/verify-email', '/device', '/oauth/authorize', '/mcp',
  '/api/auth/session', '/api/auth/activity', '/api/health', '/api/identity', '/api/editor-target',
  '/api/editor-catalog', '/api/design-systems', '/api/recents',
  editorEventPath, updateStatusPath, updateApplyPath, gitImportPath, externalIntegrationApi.publications,
]);
const routePrefixes = [
  externalIntegrationApi.profiles, '/api/working-copies', '/api/projects', '/api/external', '/api/operations',
  '/api/resources', '/api/source-exports', '/api/bridge', '/api', '/oauth', '/assets', '/p', '/.well-known/acme-challenge',
];
const knownErrors = new Set<string>([
  ...gitSyncErrorSchema.options,
  'addressed_evidence_unavailable', 'asset_unavailable', 'build_failed', 'capture_unavailable', 'evidence_unavailable',
  'export_busy', 'export_unavailable', 'external_account_key_unavailable', 'external_queue_full', 'external_store_busy',
  'external_store_unavailable', 'font_unavailable', 'git_source_unavailable', 'git_unavailable',
  'integration_network_unavailable', 'invitation_mail_unavailable', 'original_capture_unavailable',
  'provider_metadata_unavailable', 'render_index_unavailable', 'render_record_unavailable',
  'render_unavailable', 'review_unavailable', 'runtime_unavailable', 'selection_unavailable',
  'service_unavailable', 'smtp_temporary_unavailable', 'snapshot_unavailable', 'update_unavailable',
  'visual_validation_unavailable',
]);

const operationPrefix = '/api/operations/';
const unavailable = 'service_unavailable';
type TimeoutCode = 'request_receive_timeout' | 'response_idle_timeout';
const currentRequest = new AsyncLocalStorage<ExternalHttpRequestLog>();

function logPath(url: string | undefined): string | null {
  const pathname = url?.split('?', 1)[0];
  if (!pathname) return null;
  if (fixedPaths.has(pathname) ||
      pathname.startsWith(operationPrefix) && Object.hasOwn(operationSchemas, pathname.slice(operationPrefix.length))) return pathname;
  // Arbitrary path segments can include preview grants, credential IDs or private filenames.
  const prefix = routePrefixes.find(route => pathname === route || pathname.startsWith(route + '/'));
  return prefix ? prefix + '/*' : '/…';
}

function write(event: 'external_http_error' | 'external_http_timeout', method: string | null, path: string | null,
  status: number | null, code: string, started: number) {
  console.error(JSON.stringify({ event, method, path, status, code, durationMs: Math.floor(performance.now() - started) }));
}

export class ExternalHttpRequestLog {
  private readonly started = performance.now();
  private readonly method: string | null;
  private readonly path: string | null;
  private readonly socket: IncomingMessage['socket'];
  private bytesBeforeResponse?: number;
  private code = unavailable;
  private unexpected = false;
  private logged = false;

  constructor(request: IncomingMessage, private readonly response: ServerResponse) {
    this.method = request.method && methods.has(request.method) ? request.method : null;
    this.path = logPath(request.url);
    this.socket = request.socket;
    const assigned = () => { this.bytesBeforeResponse = this.socket.bytesWritten; };
    if (response.socket) assigned();
    else response.once('socket', assigned);
    const complete = () => this.complete();
    response.once('finish', complete);
    response.once('close', complete);
  }

  run(handle: () => void): void { currentRequest.run(this, handle); }

  failure(code: string): void {
    this.code = knownErrors.has(code) ? code : unavailable;
  }

  unexpectedFailure(): void {
    this.unexpected = true;
    if (this.response.destroyed || this.response.writableFinished) this.complete();
  }

  timeout(code: TimeoutCode, status = this.committedStatus): void {
    this.log('external_http_timeout', code, status);
  }

  get committedStatus(): number | null {
    // writeHead() alone can prepare headers without writing them to the socket.
    const sent = this.response.writableFinished || this.bytesBeforeResponse !== undefined && this.socket.bytesWritten > this.bytesBeforeResponse;
    return this.response.headersSent && sent ? this.response.statusCode : null;
  }

  private complete(): void {
    const status = this.committedStatus;
    if (status !== null && status >= 500 || this.unexpected) this.log('external_http_error', this.code, status);
  }

  private log(event: 'external_http_error' | 'external_http_timeout', code: string, status: number | null): void {
    if (this.logged) return;
    this.logged = true;
    write(event, this.method, this.path, status, code, this.started);
  }
}

export function logUnparsedRequestTimeout(started: number, status: number | null = null): void {
  write('external_http_timeout', null, null, status, 'request_receive_timeout', started);
}

export function noteExternalHttpFailure(code: string): void {
  currentRequest.getStore()?.failure(code);
}

export function noteUnexpectedExternalHttpFailure(): void {
  currentRequest.getStore()?.unexpectedFailure();
}
