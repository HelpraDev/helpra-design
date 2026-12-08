import { previewDocumentLifetimeMs, previewLeaseIdSchema, type PreviewLeaseInput } from '../../contracts/preview-lease.js';
import type { Subject } from './subjects.js';
import { serveUiPackageAsset, uiAssetBase, uiAssetTarget } from './git/ui-package-assets.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RenderRecord } from '../../contracts/render.js';
import type { PreviewScope } from '../../render/preview.js';
import type { LocalRendererService } from '../../render/renderer.types.js';
import type { systemPreviewHandler } from '../../render/system-preview.js';
import type { ExternalGrants, GrantScope, IssuedPreviewGrant } from './grants.js';
import { unavailableTarget } from './policy.js';
import { requestTarget } from './request.js';
import { secretDigest } from './sessions.js';
import type { ExternalStore } from './store.js';
import { renderPreviewMember } from '../../render/preview-build-paths.js';
import { expiredPreview, PreviewAssetLeases } from './preview-asset-leases.js';

const renderPath = /^\/renders\/(render-[a-f0-9-]{36})\/.+$/;
const systemPath = /^(\/system-previews\/[a-f0-9-]{36}\/[A-Za-z0-9_-]+\/)(.+)$/;
const grantPath = /^\/p\/([A-Za-z0-9_-]{43})(\/.+)$/;
const mountedPath = /^\/view\/([^/]+)(\/renders\/.+)$/;
const channel = (token: string) => secretDigest('preview-channel:' + token);

interface ReadOnlyCapture {
  digests: Set<string>;
  closed: boolean;
}

export class PreviewGrants {
  private readonly captureScope = new AsyncLocalStorage<{ scope: GrantScope; readOnly?: ReadOnlyCapture }>();
  private readonly replayGrants = new Map<string, IssuedPreviewGrant>();
  private readonly assets: PreviewAssetLeases;
  constructor(private readonly origin: string, private readonly grants: ExternalGrants,
    private readonly pinRender: (id: string, ttlMs: number) => void, store: ExternalStore) {
    this.assets = new PreviewAssetLeases(grants, store);
  }

  run<T>(scope: GrantScope, read: () => Promise<T>): Promise<T> {
    return this.captureScope.run({ scope }, read);
  }

  async runReadOnly<T>(scope: GrantScope, read: () => Promise<T>): Promise<T> {
    const readOnly = { digests: new Set<string>(), closed: false };
    try { return await this.captureScope.run({ scope, readOnly }, read); }
    finally {
      readOnly.closed = true;
      for (const digest of readOnly.digests) this.replayGrants.delete(digest);
    }
  }

  async captureUrl(record: RenderRecord): Promise<string> {
    const context = this.captureScope.getStore();
    if (!context) throw unavailableTarget();
    const issued = this.renderUrl(context.scope, record, 'capture-preview');
    if (!issued) throw unavailableTarget();
    if (context.readOnly) {
      await this.grants.checkTransientPreview(issued.grant);
      if (context.readOnly.closed) throw unavailableTarget();
      const { digest } = issued.grant;
      context.readOnly.digests.add(digest);
      this.replayGrants.set(digest, issued.grant);
    } else await this.grants.save([issued.grant]);
    return issued.previewUrl;
  }

  renderUrl(scope: GrantScope, record: RenderRecord, kind: 'render' | 'capture-preview' = 'render') {
    if (!record.previewUrl) return;
    const pathname = this.pathname(record.previewUrl);
    if (renderPath.exec(pathname)?.[1] !== record.renderId || scope.target?.workingCopyId !== record.workingCopyId ||
        scope.target.visibilityVersion !== (record.visibilityVersion ?? 1)) throw unavailableTarget();
    const issued = this.grants.preview(scope, kind, record.renderId, record.contentRevision);
    this.pinRender(record.renderId, previewDocumentLifetimeMs);
    return { grant: issued.grant, displayLeaseKey: this.grants.displayKey(scope, record.renderId), channelId: channel(issued.token), previewUrl: `${this.origin}/p/${issued.token}${pathname}` };
  }

  systemUrl(scope: GrantScope, url: string, revision: string) {
    const pathname = this.pathname(url);
    if (!systemPath.test(pathname)) throw unavailableTarget();
    const issued = this.grants.preview(scope, 'system', pathname, revision);
    return { grant: issued.grant, previewUrl: `${this.origin}/p/${issued.token}${pathname}` };
  }

  async uiPackageUrl(scope: GrantScope, sourceId: string, oid: string, pin: (expiresAt: number) => Promise<string>) {
    if (!scope.systemId) throw unavailableTarget();
    const prefix = uiAssetBase(sourceId, oid);
    const issued = this.grants.preview(scope, 'system', prefix, oid);
    issued.grant.revision = await pin(issued.grant.expiresAt);
    await this.grants.save([issued.grant]);
    return `${this.origin}/p/${issued.token}${prefix}`;
  }

  private pathname(value: string): string {
    const url = new URL(value);
    if (url.origin !== this.origin || url.search || url.hash) throw unavailableTarget();
    return url.pathname;
  }

  async updateDisplayLease(input: PreviewLeaseInput, subject: Subject, renderer: LocalRendererService): Promise<void> {
    if (input.displayKey) {
      await this.grants.authorizeDisplay(subject, input.workingCopyId, input.renderId, input.displayKey);
    } else {
      if (!input.grant) throw unavailableTarget();
      const grant = await this.grants.resolve('external-' + input.grant, subject, 'render');
      if (grant.resourceId !== input.renderId || grant.workingCopyId !== input.workingCopyId) throw unavailableTarget();
    }
    await this.assets.register(input, subject, () => renderer.updateDisplayLease(input, 'external:' + subject.userId, subject.credentialId));
  }

  async handle(request: IncomingMessage, response: ServerResponse, renderer: LocalRendererService,
    serveSystem: ReturnType<typeof systemPreviewHandler>, locateUi?: Parameters<typeof serveUiPackageAsset>[1]): Promise<void> {
    const { target, pathname } = requestTarget(request);
    if (target !== pathname) throw unavailableTarget();
    if (['serviceworker', 'sharedworker', 'worker'].includes(String(request.headers['sec-fetch-dest']))) throw unavailableTarget();
    if (request.method !== 'GET' && request.method !== 'HEAD') throw unavailableTarget();
    const match = grantPath.exec(pathname);
    if (!match?.[1] || !match[2]) throw unavailableTarget();
    const [, token, member] = match;
    const mounted = mountedPath.exec(member);
    if (member.startsWith('/view/')) {
      const leaseId = previewLeaseIdSchema.safeParse(mounted?.[1]);
      if (!leaseId.success || !mounted?.[2]) throw expiredPreview();
      return this.serveMounted(request, response, renderer, token, leaseId.data, mounted[2]);
    }
    const transient = this.replayGrants.get(secretDigest(token));
    const grant = transient ?? await this.grants.lookupPreview(token);
    const check = async () => {
      if (!transient) return this.grants.check(grant);
      try { return await this.grants.checkTransientPreview(transient); }
      catch (error) { this.replayGrants.delete(transient.digest); throw error; }
    };
    const authorized = await check();
    const scope: PreviewScope = { prefix: '/p/' + token, pathname: member, check };
    const ui = uiAssetTarget(member);
    if (ui && grant.kind === 'system' && grant.systemId && locateUi && grant.resourceId === uiAssetBase(ui.sourceId, ui.oid)) {
      if (await serveUiPackageAsset(request, locateUi, response, { pathname: member, systemId: grant.systemId, key: grant.revision, check })) return;
      throw unavailableTarget();
    }
    if (grant.kind === 'system') {
      const issued = systemPath.exec(grant.resourceId);
      if (!issued?.[1] || !issued[2] || !member.startsWith(issued[1])) throw unavailableTarget();
      if (await serveSystem(request, response, { ...scope, entry: issued[2] })) return;
    } else if (renderPath.exec(member)?.[1] === grant.resourceId) {
      const record = await renderer.getRender(grant.resourceId);
      if (record.workingCopyId !== grant.workingCopyId || record.contentRevision !== grant.revision) throw unavailableTarget();
      const visualOnly = grant.kind === 'render' && !authorized?.permissions.includes('canvas.edit');
      if (await renderer.handlePreview(request, response, { ...scope, visualOnly, channelId: channel(token) })) return;
    }
    throw unavailableTarget();
  }
  private async serveMounted(request: IncomingMessage, response: ServerResponse, renderer: LocalRendererService,
    token: string, leaseId: string, member: string): Promise<void> {
    const renderId = renderPath.exec(member)?.[1];
    if (!renderId) throw expiredPreview();
    const { grant, opened } = await this.assets.read(leaseId, secretDigest(token), renderId);
    const record = await renderer.getRender(renderId);
    if (record.workingCopyId !== grant.workingCopyId || record.contentRevision !== grant.revision) throw expiredPreview();
    const entry = '/renders/' + renderId + '/' + renderPreviewMember(record);
    let decoded: string;
    try { decoded = decodeURIComponent(member); }
    catch { throw unavailableTarget(); }
    const document = decoded === entry;
    const navigation = ['document', 'iframe', 'frame'].includes(String(request.headers['sec-fetch-dest']));
    if (document ? opened || request.method !== 'GET' : navigation || !opened) throw expiredPreview();
    const authorized = document ? await this.assets.checkDocument(grant) : await this.assets.checkAsset(leaseId, grant);
    const scope: PreviewScope = {
      prefix: '/p/' + token + '/view/' + leaseId, pathname: member,
      channelId: channel(token), assetsOnly: !document, visualOnly: !authorized?.permissions.includes('canvas.edit'),
      check: () => document ? this.assets.openDocument(leaseId, grant) : this.assets.checkAsset(leaseId, grant),
    };
    if (!await renderer.handlePreview(request, response, scope)) throw unavailableTarget();
  }

}
