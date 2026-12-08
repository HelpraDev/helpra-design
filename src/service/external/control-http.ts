import type { IncomingMessage, RequestListener } from 'node:http';
import { fileURLToPath } from 'node:url';
import { externalAccountApi } from '../../contracts/external-account.js';
import { DesignError } from '../../contracts/design-error.js';
import { externalLoginPath, isExternalDocument, isExternalPublicDocument } from '../../contracts/external-auth.js';
import { oauthPaths } from '../../contracts/external-credentials.js';
import { gitlabTokenScopeRequired } from '../../contracts/external-integrations.js';
import type { ExternalOrigins, ExternalTransportConfiguration } from '../../contracts/external.js';
import packageMetadata from '../../../package.json' with { type: 'json' };
import { sendJson } from '../http-json.js';
import { failure, statusFor } from '../results.js';
import { logGitImportFailure } from '../git-import-log.js';
import { UiAssetCache } from '../ui-asset-cache.js';
import { serveUi } from '../ui-http.js';
import { ExternalAccountAdmin, isAccountAdminRoute } from './account-admin-http.js';
import { AccountHttpContext } from './account-http-context.js';
import { ExternalPublicAccounts } from './account-public-http.js';
import { runMailOutbox, type MailSender } from './mail-outbox.js';
import { ExternalProfileHttp } from './profile-http.js';
import { createExternalAuth } from './auth-http.js';
import { InvalidCsrf } from './csrf.js';
import { noteExternalHttpFailure, noteUnexpectedExternalHttpFailure } from './http-diagnostics.js';
import { publicAssetPolicy } from './public-assets.js';
import { assertExternalHost, header, requestTarget } from './request.js';
import type { ExternalStore } from './store.js';
import type { ExternalTlsHealth } from './tls.js';
import type { createExternalEditor } from './editor.js';
import { ExternalIntegrationHttp, isIntegrationRoute } from './integrations/http.js';
import { smtpMailSource } from './integrations/mail-worker.js';
import { operatorNetwork, type IntegrationNetwork } from './integrations/network.js';
import { externalFailure } from './result-dto.js';
import { BrowserCredentialHttp, isPersonalCredentialRoute } from './oauth/browser-http.js';
import { rejectUrlCredential } from './oauth/input.js';
import { bearerChallenge } from './oauth/metadata.js';
import { isNativeOAuthRoute, NativeOAuthHttp } from './oauth/native-http.js';

const assets = /^\/assets\/[A-Za-z0-9_-]+\.(?:js|css|woff2|svg|png|ico)$/;
const uiDir = fileURLToPath(new URL('../../../dist/external/', import.meta.url));
const healthPath = '/api/health';

function isRead(request: IncomingMessage): boolean {
  return request.method === 'GET' || request.method === 'HEAD';
}

function isLoopbackHealth(request: IncomingMessage, config: ExternalTransportConfiguration): boolean {
  if (config.mode !== 'proxy' || request.socket.remoteAddress !== '127.0.0.1' ||
      request.url !== healthPath || !isRead(request)) return false;
  const host = header(request, 'host');
  return host === undefined || host === '127.0.0.1' || host === `127.0.0.1:${config.controlPort}`;
}

export function createExternalHttp(options: {
  origins: ExternalOrigins;
  store: ExternalStore;
  config: ExternalTransportConfiguration;
  editor?: Awaited<ReturnType<typeof createExternalEditor>>;
  mailSender?: MailSender;
  integrationNetwork?: IntegrationNetwork;
  health(): ExternalTlsHealth | undefined;
}) {
  const { controlOrigin, previewOrigin } = options.origins;
  const auth = createExternalAuth(options.store, controlOrigin, options.config, options.editor?.revokeSession);
  const editor = options.editor;
  const { invitations, emailChange, me } = externalAccountApi;
  const publicAccountRoutes = new Set([invitations + '/inspect', invitations + '/accept',
    emailChange + '/inspect-new', emailChange + '/confirm-new']);
  const network = options.integrationNetwork ?? operatorNetwork();
  editor?.git.start(network);
  const mail = smtpMailSource(options.store, network, controlOrigin, options.mailSender);
  const outbox = runMailOutbox(options.store, mail.sender);
  const context = editor && new AccountHttpContext(options.store, editor.accountPorts.subjects, editor.accountPorts.writes,
    auth, controlOrigin, mail.version);
  const accounts = context && editor && {
    integrations: new ExternalIntegrationHttp(context, network, editor.git, editor.workspace),
    admin: new ExternalAccountAdmin(context, editor.workspace),
    public: new ExternalPublicAccounts(context),
    profile: new ExternalProfileHttp(context),
    credentials: new BrowserCredentialHttp(context, editor.recheckCredentials),
    oauth: new NativeOAuthHttp(options.store, context.writes, controlOrigin, options.config, editor.recheckCredentials),
  };
  const cache = new UiAssetCache();
  const recovering = accounts?.integrations.recover();
  void recovering?.catch(() => undefined);
  const ui = { uiDir, previewOrigin: () => options.editor ? previewOrigin : "'none'", assetCacheControl: publicAssetPolicy(uiDir, cache) };

  function guarded(origin: string, handle: RequestListener): RequestListener {
    const expected = new URL(origin).host;
    return (request, response) => {
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Referrer-Policy', 'no-referrer');
      void (async () => {
        if (origin !== controlOrigin || !isLoopbackHealth(request, options.config)) assertExternalHost(request, expected);
        await handle(request, response);
      })().catch((error: unknown) => {
        const receiveAborted = response.destroyed && !request.complete &&
          error instanceof Error && 'code' in error && error.code === 'ECONNRESET';
        if (!(error instanceof DesignError) && !receiveAborted) noteUnexpectedExternalHttpFailure();
        if (response.destroyed) return;
        if (response.headersSent) { response.destroy(); return; }
        if (!request.complete) response.setHeader('Connection', 'close');
        const authRoute = request.url?.startsWith('/api/auth/session') || error instanceof DesignError && error.code.startsWith('external_');
        const result = authRoute ? failure(error) : externalFailure(error);
        if (!result.ok) {
          const code = result.error.code;
          const status = code === 'git_permission' || code === gitlabTokenScopeRequired.code || code === 'integration_destination_blocked'
            ? 403 : statusFor(code);
          if (status === 401 && origin === controlOrigin && request.url?.split('?', 1)[0] === '/mcp') {
            response.setHeader('WWW-Authenticate', bearerChallenge(controlOrigin));
          }
          if (error instanceof InvalidCsrf && origin === controlOrigin) response.setHeader('X-Helpra-Session-Refresh', 'csrf');
          if (status >= 500) noteExternalHttpFailure(code);
          else if (origin === controlOrigin) logGitImportFailure(request, status, code, error);
          sendJson(response, status, result);
        }
      });
    };
  }

  const control = guarded(controlOrigin, async (request, response) => {
    await recovering;
    const { target, pathname } = requestTarget(request);
    const url = new URL(target, controlOrigin);
    if (url.pathname !== pathname) throw new DesignError('missing_reference', 'External route not found.');
    if (accounts && (pathname === '/mcp' || pathname.startsWith('/api/') || isNativeOAuthRoute(pathname) ||
        pathname === oauthPaths.authorize || pathname === oauthPaths.device) && rejectUrlCredential(url)) {
      throw new DesignError('unauthorized', 'Send personal credentials using the Authorization header.');
    }
    if (target === '/api/auth/session') return auth.handle(request, response);
    if (target === '/api/auth/activity' && request.method === 'POST') return auth.activity(request, response);
    if (isRead(request)) {
      if (target === healthPath) {
        sendJson(response, 200, {
          service: 'helpra-design', version: packageMetadata.version, mode: 'external', state: 'ready',
          controlOrigin, previewOrigin, tls: options.health(),
        });
        return;
      }
      if (isExternalDocument(pathname)) {
        if (request.method === 'GET' && !isExternalPublicDocument(pathname) && !await auth.hasSession(request)) {
          response.writeHead(302, { Location: target === '/' ? '/login' : externalLoginPath(target), 'Cache-Control': 'no-store' });
          response.end();
        } else await serveUi('/external.html', request, ui, response, cache);
        return;
      }
      if (assets.test(pathname)) return serveUi(pathname, request, ui, response, cache);
    }
    if (accounts && editor) {
      if (isNativeOAuthRoute(pathname)) return editor.accountPorts.track(() => accounts.oauth.handle(request, response, url));
      if (isPersonalCredentialRoute(pathname)) return editor.accountPorts.track(() => accounts.credentials.handle(request, response, url));
      const account = publicAccountRoutes.has(pathname) ? accounts.public
        : isIntegrationRoute(pathname) ? accounts.integrations
        : isAccountAdminRoute(pathname) ? accounts.admin
        : pathname === me || pathname.startsWith(me + '/') ? accounts.profile : undefined;
      if (account) {
        await editor.accountPorts.track(() => account.handle(request, response, url));
        if (request.method !== 'GET') outbox.wake();
        return;
      }
    }
    if (options.editor && (pathname.startsWith('/api/') || target === '/mcp')) return options.editor.control(request, response, target, pathname);
    throw new DesignError('missing_reference', 'External route not found.');
  });

  const preview = guarded(previewOrigin, (request, response) => {
    if (options.editor) return options.editor.preview(request, response);
    throw new DesignError('missing_reference', 'Preview route not found.');
  });

  return { control, preview, async close() { cache.close(); await recovering?.catch(() => undefined); await outbox.close(); } };
}
