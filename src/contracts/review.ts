import { dsThemeIdSchema } from './design-system-themes.js';
import { inlineAttachmentFields, reviewImageIdSchema, reviewImageSchema, type ReviewImage, type ReviewImageInput } from './review-image.js';
import { z } from 'zod';
import { commentAuthorInput, storedCommentAttribution } from './comment-author.js';
import { artboardBackgroundSchema } from './artboard-appearance.js';
import { changeScopeSchema, diagnosticSchema, extensionsSchema, idSchema, jsonValueSchema, rectSchema, revisionSchema, viewportSchema, type Coverage, type Diagnostic } from './common.js';
import type { CaptureRef, RendererService, RenderRequest, RenderRecord, VerifySavedRenderOptions } from './render.js';
import type { ValidationReport } from './system.js';
import { containsPoint, containsRect } from './review-geometry.js';
import { commentSubmissionIdSchema, type SubmissionRejection } from './comment-submission.js';

export const commentVisualComparisonSchema = z.strictObject({
  threadId: idSchema, originalAttachmentId: idSchema.optional(), originalAvailable: z.boolean(),
  currentRenderId: idSchema.optional(), currentAvailable: z.boolean(), anchorResolved: z.boolean(),
  warningCode: z.enum(['missing_original_snapshot', 'unresolved_anchor', 'render_unavailable']).optional(),
  viewModes: z.union([z.tuple([]), z.tuple([z.literal('side_by_side'), z.literal('swipe'), z.literal('onion_skin')])]),
}).superRefine((v, ctx) => {
  if (v.originalAvailable && !v.originalAttachmentId)
    ctx.addIssue({ code: 'custom', path: ['originalAttachmentId'], message: 'Available original requires an attachment' });
  if (v.currentAvailable && !v.currentRenderId)
    ctx.addIssue({ code: 'custom', path: ['currentRenderId'], message: 'Available current render requires a render ID' });
  const bothAvailable = v.originalAvailable && v.currentAvailable;
  if (bothAvailable !== (v.viewModes.length > 0))
    ctx.addIssue({ code: 'custom', path: ['viewModes'], message: 'Comparison modes require both images' });
  if ((!bothAvailable || !v.anchorResolved) && !v.warningCode)
    ctx.addIssue({ code: 'custom', path: ['warningCode'], message: 'Missing evidence or an unresolved anchor requires a warning' });
  if ((v.warningCode === 'unresolved_anchor' && v.anchorResolved) ||
      (v.warningCode === 'missing_original_snapshot' && v.originalAvailable) ||
      (v.warningCode === 'render_unavailable' && v.currentAvailable))
    ctx.addIssue({ code: 'custom', path: ['warningCode'], message: 'Warning must agree with available evidence' });
});
export type CommentVisualComparison = z.infer<typeof commentVisualComparisonSchema>;

export const DRAWING_GEOMETRY_MAX_BYTES = 256 * 1024;
export const DEFAULT_DRAWING_STROKE_WIDTH = 3;
export const drawingColorTokenSchema = z.enum(['copper', 'blue', 'green', 'violet']);
export type DrawingColorToken = z.infer<typeof drawingColorTokenSchema>;
export const drawingPointSchema = z.strictObject({ x: z.number().finite(), y: z.number().finite() });
export type DrawingPoint = z.infer<typeof drawingPointSchema>;
export const drawingStrokeSchema = z.strictObject({
  id: idSchema,
  colorToken: drawingColorTokenSchema,
  strokeWidth: z.number().finite().min(1).max(16).default(DEFAULT_DRAWING_STROKE_WIDTH),
  points: z.array(drawingPointSchema).min(2).max(2000),
});
export type DrawingStroke = z.infer<typeof drawingStrokeSchema>;
export const DRAWING_TEXT_MAX_LENGTH = 500;
export const DRAWING_TEXT_SIZES = [14, 18, 24, 32] as const;
export const DRAWING_TEXT_LINE_HEIGHT = 1.3;
const drawingTextSchema = z.strictObject({
  id: idSchema,
  colorToken: drawingColorTokenSchema,
  text: z.string().max(DRAWING_TEXT_MAX_LENGTH).regex(/^[^\r]*$/u).refine(text => Boolean(text.trim())),
  position: drawingPointSchema,
  fontSize: z.literal(DRAWING_TEXT_SIZES),
  width: z.number().positive().max(32768),
});
export type DrawingText = z.infer<typeof drawingTextSchema>;

export const drawingArtboardLayerSchema = z.strictObject({
  artboardId: idSchema,
  viewport: viewportSchema,
  strokes: z.array(drawingStrokeSchema).max(200),
  texts: z.array(drawingTextSchema).max(200).optional(),
}).superRefine((layer, ctx) => {
  if (!layer.strokes.length && !layer.texts?.length) {
    ctx.addIssue({ code: 'custom', path: ['strokes'], message: 'Drawing layer must contain a stroke or text' });
  }
  for (const [index, { position: { x, y } }] of (layer.texts ?? []).entries()) {
    if (x < 0 || y < 0 || x >= layer.viewport.width || y >= layer.viewport.height) {
      ctx.addIssue({ code: 'custom', path: ['texts', index, 'position'], message: 'Drawing text starts outside layer viewport' });
    }
  }
});
export type DrawingArtboardLayer = z.infer<typeof drawingArtboardLayerSchema>;
export const drawingGeometrySchema = z.strictObject({
  schemaVersion: z.literal(1),
  coordSpace: z.literal('artboard-px'),
  pin: z.strictObject({ artboardId: idSchema, x: z.number().finite(), y: z.number().finite() }),
  bounds: rectSchema,
  layers: z.array(drawingArtboardLayerSchema).min(1).max(16),
}).superRefine((value, ctx) => {
  const seen = new Set<string>();
  let pinLayer: DrawingArtboardLayer | undefined;
  for (const [layerIndex, layer] of value.layers.entries()) {
    if (seen.has(layer.artboardId)) {
      ctx.addIssue({ code: 'custom', path: ['layers', layerIndex, 'artboardId'], message: 'Duplicate artboardId in drawingGeometry.layers' });
    }
    seen.add(layer.artboardId);
    if (layer.artboardId === value.pin.artboardId) {
      pinLayer = layer;
    }
    for (const [strokeIndex, stroke] of layer.strokes.entries()) {
      for (const [ptIndex, pt] of stroke.points.entries()) {
        if (pt.x < 0 || pt.y < 0 || pt.x > layer.viewport.width || pt.y > layer.viewport.height) {
          ctx.addIssue({
            code: 'custom',
            path: ['layers', layerIndex, 'strokes', strokeIndex, 'points', ptIndex],
            message: 'Drawing stroke point lies outside layer viewport',
          });
          break;
        }
      }
    }
  }
  if (!pinLayer) {
    ctx.addIssue({ code: 'custom', path: ['pin', 'artboardId'], message: 'Drawing pin artboardId must match a layer' });
    return;
  }
  if (value.pin.x < 0 || value.pin.y < 0 || value.pin.x > pinLayer.viewport.width || value.pin.y > pinLayer.viewport.height) {
    ctx.addIssue({ code: 'custom', path: ['pin'], message: 'Drawing pin lies outside artboard viewport' });
  }
  if (
    value.bounds.x < 0 ||
    value.bounds.y < 0 ||
    value.bounds.x + value.bounds.width > pinLayer.viewport.width ||
    value.bounds.y + value.bounds.height > pinLayer.viewport.height
  ) {
    ctx.addIssue({ code: 'custom', path: ['bounds'], message: 'Drawing bounds lie outside artboard viewport' });
  }
});
export const createDrawingGeometrySchema = drawingGeometrySchema.superRefine((value, ctx) => {
  const pinLayerIndex = value.layers.findIndex((layer) => layer.artboardId === value.pin.artboardId);
  const pinLayer = pinLayerIndex >= 0 ? value.layers[pinLayerIndex] : undefined;
  if (!pinLayer) return;
  const eps = 1;
  if (
    value.pin.x < value.bounds.x - eps ||
    value.pin.y < value.bounds.y - eps ||
    value.pin.x > value.bounds.x + value.bounds.width + eps ||
    value.pin.y > value.bounds.y + value.bounds.height + eps
  ) {
    ctx.addIssue({ code: 'custom', path: ['pin'], message: 'Drawing pin must lie within drawingGeometry.bounds' });
  }
  for (const [strokeIndex, stroke] of pinLayer.strokes.entries()) {
    for (const [ptIndex, pt] of stroke.points.entries()) {
      if (
        pt.x < value.bounds.x - eps ||
        pt.y < value.bounds.y - eps ||
        pt.x > value.bounds.x + value.bounds.width + eps ||
        pt.y > value.bounds.y + value.bounds.height + eps
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['layers', pinLayerIndex, 'strokes', strokeIndex, 'points', ptIndex],
          message: 'Drawing stroke point lies outside drawingGeometry.bounds',
        });
        break;
      }
    }
  }
  for (const [index, text] of (pinLayer.texts ?? []).entries()) {
    const rect = drawingTextBounds(text, pinLayer.viewport);
    if (rect.x < value.bounds.x - eps || rect.y < value.bounds.y - eps ||
      rect.x + rect.width > value.bounds.x + value.bounds.width + eps ||
      rect.y + rect.height > value.bounds.y + value.bounds.height + eps) {
      ctx.addIssue({ code: 'custom', path: ['layers', pinLayerIndex, 'texts', index],
        message: 'Drawing text lies outside drawingGeometry.bounds' });
    }
  }
});
export type DrawingGeometry = z.infer<typeof drawingGeometrySchema>;

export function drawingTextBounds(text: DrawingText, viewport?: { width: number; height: number }) {
  const { x, y } = text.position;
  const height = text.fontSize * DRAWING_TEXT_LINE_HEIGHT * text.text.split("\n").length;
  return { x, y, width: viewport ? Math.min(text.width, viewport.width - x) : text.width,
    height: viewport ? Math.min(height, viewport.height - y) : height };
}

// relativePoint is in preview document pixels. For drawing threads, pin and strokes
// use frame pixels and relativePoint mirrors drawingGeometry.pin for older clients.
export const anchorSchema = z.strictObject({
  projectId: idSchema, artboardId: idSchema, kind: z.enum(['node', 'region']), nodeId: idSchema.optional(), instanceId: idSchema.optional(),
  hints: z.strictObject({ selector: z.string().max(2048).optional(), text: z.string().max(4096).optional(), relativePoint: z.strictObject({ x: z.number().finite(), y: z.number().finite() }).optional() }).optional(), rect: rectSchema.optional(),
}).superRefine((value, ctx) => {
  if (value.kind === 'node' && !value.nodeId) ctx.addIssue({ code: 'custom', path: ['nodeId'], message: 'A node anchor requires a stable node ID' });
  if (value.kind === 'region' && !value.rect) ctx.addIssue({ code: 'custom', path: ['rect'], message: 'A regional anchor requires a logical rectangle' });
});
export type Anchor = z.infer<typeof anchorSchema>;
export const observedSchema = z.strictObject({ contentRevision: revisionSchema, renderId: idSchema, theme: dsThemeIdSchema, viewport: viewportSchema, scenario: z.string().min(1), scroll: z.strictObject({ x: z.number().finite(), y: z.number().finite() }) });
export type ObservedRender = z.infer<typeof observedSchema>;
export const drawingObservationSchema = observedSchema.omit({ renderId: true }).extend({
  kind: z.literal('artboard_geometry'), renderId: z.never().optional(), background: artboardBackgroundSchema.optional(),
});
const commentObservationSchema = z.union([observedSchema, drawingObservationSchema]);
export type DrawingObservation = z.infer<typeof drawingObservationSchema>;
export type ReviewActor = 'human' | 'agent';
export interface AnchorResolution { status: 'exact' | 'candidate' | 'missing' | 'ambiguous'; anchor: Anchor; candidates?: Anchor[]; rect?: z.infer<typeof rectSchema>; renderId?: string; reason?: string }
export const addressedSchema = z.strictObject({
  threadVersion: z.number().int().positive(), contentRevision: revisionSchema, validationId: idSchema,
  captureIds: z.array(idSchema), summary: z.string().min(1), limitations: z.array(z.string().min(1)),
  complete: z.boolean().optional(), visualComparison: commentVisualComparisonSchema.optional(),
});
export const threadRequirementsSchema = z.array(z.strictObject({ property: z.string().trim().min(1), value: jsonValueSchema })).max(100);
export const threadCoreSchema = z.strictObject({
  schemaVersion: z.literal(1), id: idSchema, projectId: idSchema, target: anchorSchema, changeScope: changeScopeSchema,
  threadVersion: z.number().int().positive(), status: z.enum(['open', 'addressed', 'resolved']),
  messages: z.array(z.strictObject({
    id: idSchema, ...commentAuthorInput, body: z.string().max(100000),
    attachments: z.array(reviewImageSchema).max(6).optional(), createdAt: z.iso.datetime(),
    editable: z.literal(true).optional(), isOwn: z.boolean().optional(),
  }).refine(message => Boolean(message.author || message.authorType || message.role || message.authorName || message.agentName),
    'A comment must have an author').transform(({ author, authorType, role, authorName, agentName, ...message }) => ({
    ...message, ...storedCommentAttribution({ author, authorType, role, authorName, agentName }),
  }))).min(1),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(), observed: z.union([
    observedSchema.extend({ verifiedNodeRect: rectSchema.optional() }), drawingObservationSchema.extend({ verifiedNodeRect: z.never().optional() }),
  ]),
  drawingAttachmentId: reviewImageIdSchema.optional(),
  retiredSourceRevisions: z.array(revisionSchema).max(24).optional(),
  originalCapturePending: z.literal(true).optional(), addressed: addressedSchema.optional(), requirements: threadRequirementsSchema.optional(), drawingGeometry: drawingGeometrySchema.optional(), warnings: z.array(diagnosticSchema).optional(), extensions: extensionsSchema,
});
export type Thread = z.infer<typeof threadCoreSchema> & { originalCapture?: CaptureRef };
export const createThreadInputSchema = z.strictObject({
  workingCopyId: idSchema,
  submissionId: commentSubmissionIdSchema.optional(),
  target: anchorSchema,
  ...commentAuthorInput,
  changeScope: changeScopeSchema.optional(),
  observed: commentObservationSchema,
  body: z.string().trim().max(100000).default(''),
  ...inlineAttachmentFields,
  originalCaptureId: idSchema.optional(),
  captureOriginal: z.literal(true).optional(),
  liveNodeGeometry: z.literal(true).optional(),
  requirements: threadRequirementsSchema.optional(),
  drawingGeometry: createDrawingGeometrySchema.optional(),
  drawingAttachmentId: reviewImageIdSchema.optional(),
  drawingLayerRenders: z.array(z.strictObject({ artboardId: idSchema, renderId: idSchema.nullable() })).min(1).max(16).optional()
    .describe('Required for a new drawing on two or more artboards when observed.renderId is present. Supply one entry per layer, using null only for a saved empty sketch. Retrying an already saved legacy payload still retrieves its receipt.'),
}).superRefine(({ target, observed, drawingGeometry, drawingAttachmentId, originalCaptureId, captureOriginal, liveNodeGeometry, body, attachmentIds, inlineAttachments }, ctx) => {
  if (drawingAttachmentId && !(drawingGeometry && (attachmentIds?.includes(drawingAttachmentId) || inlineAttachments?.some(image => image.mimeType === 'image/png')))) {
    ctx.addIssue({ code: 'custom', path: ['drawingAttachmentId'], message: 'The drawing image must be attached to a drawing comment' });
  }
  if (!observed.renderId && (!drawingGeometry || target.kind !== 'region' || originalCaptureId || captureOriginal || observed.scroll.x !== 0 || observed.scroll.y !== 0)) {
    ctx.addIssue({ code: 'custom', path: ['observed'], message: 'Artboard geometry without a render is only valid for a drawing on an unscrolled region' });
  }
  if (!body && !(attachmentIds?.length || inlineAttachments?.length)) ctx.addIssue({ code: 'custom', path: ['body'], message: 'Provide text or a review attachment' });
  if (captureOriginal && (originalCaptureId || !target.rect)) ctx.addIssue({ code: 'custom', path: ['captureOriginal'], message: 'Request a capture with a target rectangle or provide an existing capture' });
  const point = target.hints?.relativePoint;
  if (liveNodeGeometry && (target.kind !== 'node' || !target.rect || !point || drawingGeometry)) {
    ctx.addIssue({ code: 'custom', path: ['liveNodeGeometry'], message: 'Live node geometry requires a node, rectangle and pin point' });
  }
  if (!point) return;
  const viewport = { ...(drawingGeometry ? { x: 0, y: 0 } : observed.scroll), ...observed.viewport };
  if (!containsPoint(viewport, point) || (target.rect && !containsPoint(target.rect, point))) {
    ctx.addIssue({ code: 'custom', path: ['target', 'hints', 'relativePoint'], message: 'Comment pin must lie inside the observed viewport and target' });
  }
  if (target.kind === 'region' && target.rect && !containsRect(viewport, target.rect)) {
    ctx.addIssue({ code: 'custom', path: ['target', 'rect'], message: 'Comment region must lie inside the observed viewport' });
  }
}).meta({
  if: { required: ['observed', 'drawingGeometry'], properties: {
    observed: { required: ['renderId'] },
    drawingGeometry: { required: ['layers'], properties: { layers: { minItems: 2 } } },
  } },
  then: { required: ['drawingLayerRenders'] },
});
export type CreateThreadInput = z.infer<typeof createThreadInputSchema>;
export function needsDrawingLayerRenders(input: CreateThreadInput): boolean {
  return Boolean(input.observed.renderId && input.drawingGeometry && input.drawingGeometry.layers.length > 1 && !input.drawingLayerRenders);
}
export interface ThreadCreationIdentity {
  key: string;
  fingerprint: string;
  sourceApprovalOperationId: string;
  observation: 'observed-render' | 'generated-handoff-preview';
}
export const replyThreadInputSchema = z.strictObject({ workingCopyId: idSchema, threadId: idSchema, expectedThreadVersion: z.number().int().positive(), body: z.string().trim().max(100000).default(''),
  ...commentAuthorInput, ...inlineAttachmentFields, requirements: threadRequirementsSchema.optional(), replySubmissionId: z.uuid().optional(),
}).refine(input => Boolean(input.body || input.attachmentIds?.length || input.inlineAttachments?.length), 'Provide text or a review attachment');
export type ReplyThreadInput = z.infer<typeof replyThreadInputSchema>;
export function submittedReplyId(submissionId: string): string { return `message_reply_${submissionId}`; }
export const editReplyInputSchema = z.strictObject({ workingCopyId: idSchema, threadId: idSchema, editMessageId: idSchema,
  expectedThreadVersion: z.number().int().positive(), body: z.string().trim().max(100000) });
export type EditReplyInput = z.infer<typeof editReplyInputSchema>;
const commentStatusScopeSchema = z.union([
  z.strictObject({ expectedRevision: revisionSchema, pageId: idSchema }),
  z.strictObject({ expectedRevision: revisionSchema, canvasId: idSchema }),
]);
export type CommentStatusScope = z.infer<typeof commentStatusScopeSchema>;
export const setThreadStatusInputSchema = z.strictObject({
  workingCopyId: idSchema, threadId: idSchema, expectedThreadVersion: z.number().int().positive(),
  status: z.enum(['open', 'resolved']), scope: commentStatusScopeSchema.optional(),
}).refine(input => !input.scope || input.status === 'resolved', 'Scope is supported when resolving a comment');
export type SetThreadStatusInput = z.infer<typeof setThreadStatusInputSchema>;
export const deleteThreadInputSchema = z.strictObject({ workingCopyId: idSchema, threadId: idSchema, expectedThreadVersion: z.number().int().positive() });
export type DeleteThreadInput = z.infer<typeof deleteThreadInputSchema>;
export interface DeleteThreadResult { deleted: true; threadId: string; workingCopyId: string; artboardId: string }
export const markAddressedInputSchema = z.strictObject({ workingCopyId: idSchema, threadId: idSchema, expectedThreadVersion: z.number().int().positive(), contentRevision: revisionSchema, validationId: idSchema, captureIds: z.array(idSchema).max(1000), summary: z.string().trim().min(1).max(100000), limitations: z.array(z.string().trim().min(1).max(4096)).max(100).optional() });
export type MarkAddressedInput = z.infer<typeof markAddressedInputSchema>;
export const commentQuerySchema = z.strictObject({
  workingCopyId: idSchema, threadId: idSchema.optional(), artboardId: idSchema.optional(), pageId: idSchema.optional(), canvasId: idSchema.optional(),
  status: z.enum(['open', 'addressed', 'resolved', 'active']).optional(), order: z.literal('newest').optional(),
  cursor: z.string().max(4096).optional(), limit: z.number().int().min(1).max(200).optional(), waitForOriginals: z.boolean().optional(),
});
export type CommentQuery = z.infer<typeof commentQuerySchema>;
export function matchesCommentStatus(thread: Thread, status: CommentQuery['status']): boolean {
  return !status || (status === 'active' ? thread.status !== 'resolved' : thread.status === status);
}
export const resolveAnchorInputSchema = z.strictObject({ workingCopyId: idSchema, anchor: anchorSchema, renderId: idSchema });
export type ResolveAnchorInput = z.infer<typeof resolveAnchorInputSchema>;
export const attachmentInputSchema = z.strictObject({ workingCopyId: idSchema, captureId: idSchema });
export type AttachmentInput = z.infer<typeof attachmentInputSchema>;
export const anchorMapSchema = z.strictObject({ schemaVersion: z.literal(1), mappings: z.array(z.strictObject({ from: anchorSchema, to: anchorSchema, author: z.enum(['human', 'agent']), reason: z.string().trim().min(1) })) });
export type AnchorMap = z.infer<typeof anchorMapSchema>;
export interface CommentItem { thread: Thread; anchorStatus: AnchorResolution }
export interface CommentList { projectId: string; workingCopyId: string; contentRevision: string; threads: CommentItem[]; attachments?: ReviewImage[]; coverage: Coverage; warnings: Diagnostic[]; nextCursor?: string; resolvedCount?: number; resolvedMembershipHash?: string; groupMembershipHash?: string }
export interface ReviewResource { bytes: Uint8Array; mimeType: string; name: string }
export interface ReviewEvidencePort {
  getRender(renderId: string): Promise<RenderRecord>;
  inspectDom: RendererService['inspectDom'];
  inspectCommentGeometry?: RendererService['inspectDom'];
  verifySavedRender?(record: RenderRecord, options?: VerifySavedRenderOptions): Promise<void>;
  getCapture(captureId: string): Promise<CaptureRef>;
  getValidation(workingCopyId: string, validationId: string): Promise<ValidationReport>;
  readResource(id: string): Promise<ReviewResource>;
  captureRegion?: RendererService['captureRegion'];
  captureArtboard?: RendererService['captureArtboard'];
  currentRender?(input: RenderRequest): Promise<RenderRecord | undefined>;
}
export interface ReviewService {
  openThreads?(workingCopyId: string): Promise<Thread[]>;
  uploadReviewImage?(input: ReviewImageInput & { workingCopyId: string }, signal?: AbortSignal): Promise<ReviewImage>;
  resolveReviewImages?(workingCopyId: string, ids?: string[], inline?: ReviewImageInput[]): Promise<ReviewImage[]>;
  acquireMutationLease(workingCopyId: string, portable?: { checkDeadline(): void }): Promise<(movedRoot?: string) => Promise<void>>;
  listComments(input: CommentQuery): Promise<CommentList>;
  getThread(workingCopyId: string, threadId: string): Promise<Thread>;
  ensureOriginal(workingCopyId: string, thread: Thread): Promise<Thread>;
  createThread(input: CreateThreadInput, actor: ReviewActor, ownerId?: string, signal?: AbortSignal): Promise<Thread>;
  prepareThread?(input: CreateThreadInput, actor: ReviewActor, ownerId?: string, signal?: AbortSignal): Promise<() => Promise<Thread>>;
  probeSubmission?(input: CreateThreadInput, actor: ReviewActor, ownerId: string): Promise<Thread | undefined>;
  readSubmission?(input: CreateThreadInput, actor: ReviewActor, ownerId: string, signal?: AbortSignal, clockRejected?: boolean): Promise<Thread | undefined>;
  rejectSubmission?(input: CreateThreadInput, actor: ReviewActor, ownerId: string, rejection: SubmissionRejection, signal?: AbortSignal): Promise<Thread | undefined>;
  createThreadOnce?(input: CreateThreadInput, identity: ThreadCreationIdentity, ownerId?: string): Promise<Thread>;
  replyThread(input: ReplyThreadInput, actor: ReviewActor, ownerId?: string): Promise<Thread>;
  editMessage?(input: EditReplyInput, editor: { userId: string; admin: boolean }): Promise<Thread>;
  setThreadStatus(input: SetThreadStatusInput, actor: ReviewActor): Promise<Thread>;
  deleteThread(input: DeleteThreadInput, actor: ReviewActor): Promise<DeleteThreadResult>;
  purgeArtboardThreads(workingCopyId: string, artboardIds: readonly string[], actor: ReviewActor): Promise<string[]>;
  markAddressed(input: MarkAddressedInput, actor: ReviewActor): Promise<Thread>;
  resolveAnchor(input: ResolveAnchorInput): Promise<AnchorResolution>;
  resolveThreadAnchor(workingCopyId: string, thread: Thread, renderId: string): Promise<AnchorResolution>;
  putAttachment(input: AttachmentInput): Promise<CaptureRef>;
  readResource(id: string): Promise<ReviewResource>;
}
