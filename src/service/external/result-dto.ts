import { dsDocSizeDetailsSchema } from '../../contracts/design-system-lifecycle.js';
import { gitUiLibraryDescriptorConflict, systemGitUnlinkErrors, uiLibraryErrors, uiPackageNameSchema } from '../../contracts/system-ui-library.js';
import { sharedPackageIdSchema } from '../../contracts/project-component-dirs.js';
import { z } from 'zod';
import type { Diagnostic, OperationResult } from '../../contracts/common.js';
import { isRejectedSubmission, rejectedSubmissionMessage, submissionClockAhead, submissionClockDetails, submissionRejectionDetails } from '../../contracts/comment-submission.js';
import { sourceReferenceSchema } from '../../contracts/context-read.schemas.js';
import { gitAutoSyncViewSchema, gitImportSystemRequired, gitlabTokenScopeRequired, gitPublicationPending, gitPublicationRecovery, gitSystemCreationPending } from '../../contracts/external-integrations.js';
import type { GraphQueryResult } from '../../contracts/graph.types.js';
import type { ContextResult } from '../../contracts/operations.js';
import { visualTopologyWarnings } from '../../contracts/topology-warnings.js';
import type { Manifest } from '../../contracts/project.js';
import { captureRefSchema, renderRecordSchema, type ResourceRef } from '../../contracts/render.js';
import { missingStagedAttachmentsSchema, reviewImageSchema, type ReviewImage } from '../../contracts/review-image.js';
import { threadCoreSchema, type Thread } from '../../contracts/review.js';
import { systemBrowserResultSchema } from '../../contracts/system-browser.schemas.js';
import { workflowReviewSchema } from '../../contracts/workflow.js';
import { externalResult } from '../remote-results.js';
import { failure } from '../results.js';
import { messageOwner } from '../../review/message-owner.js';
import { workflowFailureSchema } from './workflow/protocol.js';
import type { ExternalGrants, GrantScope } from './grants.js';
import { projectPermissions, unavailableTarget } from './policy.js';
import type { PreviewGrants } from './preview-grants.js';
import type { ResourceGrant } from './project-protocol.js';

export function externalFailure(error: unknown): OperationResult<never> {
  const result = failure(error);
  if (result.ok) return result;
  const { code } = result.error;
  const safeMessage = [gitImportSystemRequired, gitlabTokenScopeRequired, gitPublicationPending, gitPublicationRecovery,
    gitSystemCreationPending, gitUiLibraryDescriptorConflict, systemGitUnlinkErrors.required].find(problem => problem.code === code);
  const unverified = systemGitUnlinkErrors.unverified;
  const message = isRejectedSubmission(code) ? rejectedSubmissionMessage[code]
    : code === unverified.code && result.error.message === unverified.message
      ? unverified.message : safeMessage?.message ?? `Design operation failed (${code}).`;
  if (code === uiLibraryErrors.required || code === uiLibraryErrors.mismatch) {
    const required = z.object({ requiredSourceId: sharedPackageIdSchema.optional(), requiredPackageName: uiPackageNameSchema.optional() });
    const mismatch = z.object({ expectedPackageName: uiPackageNameSchema, actualPackageName: uiPackageNameSchema });
    const details = (code === uiLibraryErrors.required ? required : mismatch).safeParse(result.error.details);
    return { ok: false, error: { code, message, ...(details.success ? { details: details.data } : {}) } };
  }
  if (code === 'git_binding_conflict') {
    const details = z.object({ view: gitAutoSyncViewSchema.omit({ outcome: true }).extend({ lastErrorCode: z.string().regex(/^[a-z][a-z0-9_]{0,127}$/iu).nullable() }).nullable() }).safeParse(result.error.details);
    return { ok: false, error: { code, message, ...(details.success ? { details: details.data } : {}) } };
  }
  const problem = workflowFailureSchema.safeParse({ ...result.error });
  const clock = code === submissionClockAhead ? submissionClockDetails(result.error.details) : undefined;
  const missingStaging = code === 'missing_reference' ? missingStagedAttachmentsSchema.safeParse(result.error.details).data : undefined;
  const docSize = code === 'resource_limit' ? dsDocSizeDetailsSchema.safeParse(result.error.details).data : undefined;
  const sourceRetry = code === 'source_conflict' ? z.object({ retryable: z.literal(true) }).safeParse(result.error.details).data : undefined;
  const includeDetails = clock ?? missingStaging ?? docSize ?? sourceRetry ?? (isRejectedSubmission(code) ? submissionRejectionDetails(result.error.details)
    : ['workflow_conflict', 'review_conflict', 'visibility_conflict'].includes(code) && problem.success && problem.data.details);
  return { ok: false, error: { code, message, ...(includeDetails ? { details: includeDetails } : {}) } };
}

export function displayManifest(manifest: Manifest, visualOnly: boolean): Manifest {
  const { extensions: _extensions, designSystemRef, ...portable } = manifest;
  return {
    ...portable,
    ...(designSystemRef ? { designSystemRef: { systemId: designSystemRef.systemId } } : {}),
    ...(visualOnly ? { canvases: [], sourceRoots: [], assetRoots: [], componentDirs: undefined, defaultComponentDir: undefined } : {}),
  };
}

type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function diagnostics(values: readonly Diagnostic[]): Diagnostic[] {
  return values.map(({ code, severity, targetId }) => ({ code, severity, targetId, message: `Design diagnostic (${code}).` }));
}
const refSchema = z.object({ id: z.string(), url: z.string() });
const threadSchema = threadCoreSchema.extend({ originalCapture: captureRefSchema.optional() });
const resourceUri = (id: string) => `helpra-design://resources/${id}`;

export class ExternalProjection {
  private readonly queued: ResourceGrant[] = [];
  private readonly permissions;
  constructor(private readonly scope: GrantScope, private readonly grants: ExternalGrants, private readonly preview: PreviewGrants) {
    this.permissions = projectPermissions(scope.subject, scope.target);
  }

  private get visualOnly(): boolean { return !this.permissions.includes('canvas.edit'); }

  private resource(ref: ResourceRef, revision = ''): ResourceRef {
    if (ref.url !== `/api/resources/${ref.id}` || !/^(?:resource|capture|attachment)[-_][a-z0-9_-]+$/.test(ref.id) &&
        !/^review_image_[a-f0-9]{64}_[a-f0-9]{64}$/.test(ref.id)) throw unavailableTarget();
    const issued = this.grants.resource(this.scope, ref.id, revision);
    this.queued.push(issued.grant);
    return issued.ref;
  }

  private image(value: ReviewImage): ReviewImage {
    const id = value.resourceUri.startsWith('helpra-design://resources/') ? value.resourceUri.slice('helpra-design://resources/'.length) : '';
    const { url, id: scoped } = this.resource({ id, url: value.url });
    return { ...value, url, resourceUri: resourceUri(scoped) };
  }

  private images(value: unknown): ReviewImage[] | undefined {
    const parsed = z.array(reviewImageSchema).safeParse(value);
    return parsed.success ? parsed.data.map(image => this.image(image)) : undefined;
  }

  private capture(value: unknown) {
    const capture = captureRefSchema.parse(value);
    const { resource, visualDiff, warnings, ...data } = capture;
    return { ...data, warnings: diagnostics(warnings), resource: this.resource(resource, capture.contentRevision),
      ...(visualDiff ? { visualDiff: { ...visualDiff, resource: visualDiff.resource && this.resource(visualDiff.resource, capture.contentRevision) } } : {}) };
  }

  private thread(value: unknown): Thread {
    const saved = threadSchema.parse(value);
    const { extensions: _extensions, originalCapture, messages, ...thread } = saved;
    const { subject } = this.scope;
    const receiptOnly = this.scope.action === 'design_create_comment' && !this.permissions.includes('comments.read');
    const visibleMessages = receiptOnly ? messages.slice(0, 1).filter(message => messageOwner(saved, message.id) === subject.userId) : messages;
    if (!visibleMessages.length) throw unavailableTarget();
    return {
      ...thread, messages: visibleMessages.map(({ editable: _editable, isOwn: _isOwn, ...message }) => ({
        ...message, isOwn: message.author === 'human' && messageOwner(saved, message.id) === subject.userId,
        attachments: this.images(message.attachments),
        ...(this.permissions.includes('comments.write') &&
          (subject.globalRole === 'Admin' || messageOwner(saved, message.id) === subject.userId) ? { editable: true } : {}),
      })),
      ...(this.visualOnly || receiptOnly ? { changeScope: { kind: 'artboard', artboardId: thread.target.artboardId },
        addressed: undefined, requirements: undefined } : {}),
      ...(receiptOnly ? { originalCapturePending: undefined } : {}),
      warnings: thread.warnings && diagnostics(thread.warnings),
      ...(!receiptOnly && originalCapture ? { originalCapture: this.capture(originalCapture) } : {}),
    };
  }

  private reviewResult(data: RecordValue) {
    const approvalAttachments = (items: unknown) => Array.isArray(items) ? items.map((item: unknown) => {
      if (!record(item)) throw unavailableTarget();
      return { ...item, attachments: this.images(item.attachments),
        ...(record(item.approval) ? { approval: { ...item.approval, attachments: this.images(item.approval.attachments) } } : {}) };
    }) : undefined;
    const { threads, attachments, artboards, updated, approvals, ...fields } = data;
    return {
      ...fields,
      ...(Array.isArray(threads) ? { threads: threads.map((item: unknown) => {
        if (!record(item)) throw unavailableTarget();
        return { anchorStatus: item.anchorStatus, thread: this.thread(item.thread) };
      }) } : {}),
      attachments: this.images(attachments), artboards: approvalAttachments(artboards),
      updated: approvalAttachments(updated), approvals: approvalAttachments(approvals),
    };
  }

  private workflowReview(data: unknown) {
    const { items, ...review } = workflowReviewSchema.parse(data);
    return { ...review, items: items.map(item => ({ ...item, attachments: this.images(item.attachments),
      approval: item.approval && { ...item.approval, attachments: this.images(item.approval.attachments) },
    })) };
  }

  private context(data: ContextResult) {
    const visibilityVersion = this.scope.target?.visibilityVersion;
    if (!this.visualOnly) return {
      ...data, visibilityVersion, manifest: displayManifest(data.manifest, false), sources: data.sources?.map(value => {
        const source = sourceReferenceSchema.parse(value), resource = this.resource(source.resource, data.contentRevision);
        return { ...source, resource, uri: resourceUri(resource.id) };
      }),
    };
    const { projectId, workingCopyId, contentRevision, manifest, topology, coverage, nextCursor, topologyIncomplete,
      navigationSelection, reviewSequence, sketchArtboards, approvalCounts } = data;
    return { projectId, workingCopyId, contentRevision, visibilityVersion, manifest: displayManifest(manifest, true),
      nextCursor, topologyIncomplete, navigationSelection, reviewSequence, sketchArtboards, approvalCounts,
      coverage: { ...coverage, warnings: visualTopologyWarnings(coverage.warnings) }, warnings: visualTopologyWarnings(data.warnings),
      topology: topology && {
        canvases: topology.canvases.map(({ value }, index) => ({
          path: `visual/canvas-${index}.json`, value: { schemaVersion: 1, id: value.id, name: value.name, order: value.order, pagePaths: [] },
        })),
        pages: topology.pages.map(({ value }, index) => ({
          path: `visual/page-${index}.json`, value: { schemaVersion: 1, id: value.id, canvasId: value.canvasId,
            name: value.name, order: value.order, artboardPaths: [], annotations: value.annotations },
        })),
        artboards: topology.artboards.map(({ value }, index) => ({
          path: `visual/board-${index}.json`, value: { schemaVersion: 1, id: value.id, name: value.name, pageId: value.pageId,
            order: value.order, position: value.position, viewport: value.viewport, theme: value.theme, background: value.background,
            borderRadius: value.borderRadius, reference: value.reference, approval: value.approval, transitions: value.transitions,
            scenario: { id: value.scenario.id }, entrypoint: { kind: value.entrypoint.kind, path: 'visual/preview.html' } },
        })),
      },
    };
  }

  private graph(data: GraphQueryResult) {
    if (!this.visualOnly) return data;
    return {
      projectId: data.projectId, workingCopyId: data.workingCopyId, contentRevision: data.contentRevision,
      items: data.items.flatMap(item => item.type === 'node' ? [{ type: 'node', node: {
        id: item.node.id, kind: item.node.kind, name: item.node.name, parentId: item.node.parentId,
        canvasId: item.node.canvasId, pageId: item.node.pageId, viewport: item.node.artboard?.viewport,
        theme: item.node.artboard?.theme,
      } }] : []), total: data.total, nextCursor: data.nextCursor, warnings: [],
    };
  }

  private project(data: unknown): unknown {
    const action = this.scope.action;
    if (action === 'design_render') {
      const { previewUrl, channelId, diagnostics: warnings, ...record } = renderRecordSchema.parse(data);
      const issued = this.preview.renderUrl(this.scope, { ...record, previewUrl, channelId, diagnostics: warnings });
      if (issued) this.queued.push(issued.grant);
      const { visibilityVersion: _visibility, dependencyPaths: _inputs, ...portable } = record;
      return { ...portable, channelId: issued?.channelId ?? channelId, previewUrl: issued?.previewUrl,
        displayLeaseKey: issued?.displayLeaseKey, previewExpiresAt: issued && new Date(issued.grant.expiresAt).toISOString(), diagnostics: diagnostics(warnings) };
    }
    if (['design_screenshot_artboard', 'design_screenshot_region', 'design_screenshot_comment'].includes(action)) return this.capture(data);
    if (['design_create_comment', 'design_reply_comment', 'design_set_comment_status', 'design_mark_addressed'].includes(action)) return this.thread(data);
    if (action === 'design_upload_review_attachment') {
      const image = reviewImageSchema.parse(data);
      this.queued.push(this.grants.staged(this.scope, image.attachmentId));
      return this.image(image);
    }
    if (action === 'design_get_context') return this.context(data as ContextResult);
    if (action === 'design_query_graph') return this.graph(data as GraphQueryResult);
    if (action === 'design_get_artboard_workflow' || action === 'design_set_artboard_workflow') return this.workflowReview(data);
    if (!record(data)) return data;
    if (action === 'design_get_comment_evidence' && this.visualOnly) {
      const { projectId, workingCopyId, threadId, threadVersion, observedRevision, addressedRevision } = data;
      return { projectId, workingCopyId, threadId, threadVersion, observedRevision, addressedRevision,
        attachments: this.images(data.attachments), diffStatus: 'unavailable', diff: [], total: 0, warnings: [] };
    }
    if (['design_list_comments', 'design_get_comment_evidence', 'design_prepare_handoff',
      'design_set_artboard_approval', 'design_list_artboard_approvals'].includes(action)) return this.reviewResult(data);
    const browser = systemBrowserResultSchema.safeParse(data);
    if (browser.success) {
      const result = browser.data;
      if (result.browser.kind === 'file') return { ...result,
        browser: { ...result.browser, resource: this.resource(result.browser.resource, result.contentRevision) } };
      if (result.browser.kind === 'preview') {
        const scoped = this.preview.systemUrl(this.scope, result.browser.preview.url, result.contentRevision);
        this.queued.push(scoped.grant);
        return { ...result, browser: { ...result.browser, preview: { ...result.browser.preview, url: scoped.previewUrl } } };
      }
      return result;
    }
    return this.projectFiles(data);
  }

  private projectFiles(data: RecordValue) {
    const projectResources = (items: unknown) => Array.isArray(items) ? items.map((entry: unknown) => {
      if (!record(entry)) throw unavailableTarget();
      const { previewResourceUri: _legacyUri, resource, ...value } = entry;
      return resource ? { ...value, resource: this.resource(refSchema.parse(resource)) } : value;
    }) : items;
    if (this.scope.action === 'design_export') return { ...data, files: projectResources(data.files) };
    if (this.scope.action === 'design_screenshot_design_system') return { ...data, resource: this.resource(refSchema.parse(data.resource)) };
    if (this.scope.action === 'design_get_project_brief') return { ...data, referenceScreens: projectResources(data.referenceScreens) };
    return data;
  }

  async result(data: unknown): Promise<unknown> {
    const projected = this.project(data);
    await this.grants.save(this.queued);
    const portable = externalResult({ ok: true, data: projected });
    return portable.ok ? portable.data : undefined;
  }
}
