import { dsThemeIdSchema } from './design-system-themes.js';
import { inlineAttachmentFields, reviewImageSchema, type ReviewImage, type ReviewImageInput } from './review-image.js';
import { z } from 'zod';
import { artboardBackgroundSchema } from './artboard-appearance.js';
import { changeScopeSchema, diagnosticSchema, extensionsSchema, idSchema, jsonValueSchema, rectSchema, revisionSchema, viewportSchema, type Coverage, type Diagnostic } from './common.js';
import type { CaptureRef, RendererService, RenderRequest, RenderRecord } from './render.js';
import type { ValidationReport } from './system.js';
import { containsPoint, containsRect } from './review-geometry.js';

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
export const drawingColorTokenSchema = z.enum(['copper', 'blue', 'green', 'violet']);
export type DrawingColorToken = z.infer<typeof drawingColorTokenSchema>;
export const drawingPointSchema = z.strictObject({ x: z.number().finite(), y: z.number().finite() });
export type DrawingPoint = z.infer<typeof drawingPointSchema>;
export const drawingStrokeSchema = z.strictObject({
  id: idSchema,
  colorToken: drawingColorTokenSchema,
  strokeWidth: z.number().finite().min(1).max(16).default(3),
  points: z.array(drawingPointSchema).min(2).max(2000),
});
export type DrawingStroke = z.infer<typeof drawingStrokeSchema>;
export const drawingArtboardLayerSchema = z.strictObject({
  artboardId: idSchema,
  viewport: viewportSchema,
  strokes: z.array(drawingStrokeSchema).min(1).max(200),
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
});
export type DrawingGeometry = z.infer<typeof drawingGeometrySchema>;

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
  messages: z.array(z.strictObject({ id: idSchema, author: z.enum(['human', 'agent']), body: z.string().max(100000), attachments: z.array(reviewImageSchema).max(6).optional(), createdAt: z.iso.datetime() })).min(1),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(), observed: commentObservationSchema,
  originalCapturePending: z.literal(true).optional(), addressed: addressedSchema.optional(), requirements: threadRequirementsSchema.optional(), drawingGeometry: drawingGeometrySchema.optional(), warnings: z.array(diagnosticSchema).optional(), extensions: extensionsSchema,
});
export type Thread = z.infer<typeof threadCoreSchema> & { originalCapture?: CaptureRef };
export const createThreadInputSchema = z.strictObject({ workingCopyId: idSchema, target: anchorSchema, changeScope: changeScopeSchema.optional(), observed: commentObservationSchema, body: z.string().trim().max(100000).default(''), ...inlineAttachmentFields, originalCaptureId: idSchema.optional(), captureOriginal: z.literal(true).optional(), requirements: threadRequirementsSchema.optional(), drawingGeometry: createDrawingGeometrySchema.optional() }).superRefine(({ target, observed, drawingGeometry, originalCaptureId, captureOriginal, body, attachmentIds, inlineAttachments }, ctx) => {
  if (!observed.renderId && (!drawingGeometry || target.kind !== 'region' || originalCaptureId || captureOriginal || observed.scroll.x !== 0 || observed.scroll.y !== 0)) {
    ctx.addIssue({ code: 'custom', path: ['observed'], message: 'Artboard geometry without a render is only valid for a drawing on an unscrolled region' });
  }
  if (!body && !(attachmentIds?.length || inlineAttachments?.length)) ctx.addIssue({ code: 'custom', path: ['body'], message: 'Provide text or a review attachment' });
  if (captureOriginal && (originalCaptureId || !target.rect)) ctx.addIssue({ code: 'custom', path: ['captureOriginal'], message: 'Request a capture with a target rectangle or provide an existing capture' });
  const point = target.hints?.relativePoint;
  if (!point) return;
  const viewport = { ...(drawingGeometry ? { x: 0, y: 0 } : observed.scroll), ...observed.viewport };
  if (!containsPoint(viewport, point) || (target.rect && !containsPoint(target.rect, point))) {
    ctx.addIssue({ code: 'custom', path: ['target', 'hints', 'relativePoint'], message: 'Comment pin must lie inside the observed viewport and target' });
  }
  if (target.kind === 'region' && target.rect && !containsRect(viewport, target.rect)) {
    ctx.addIssue({ code: 'custom', path: ['target', 'rect'], message: 'Comment region must lie inside the observed viewport' });
  }
});
export type CreateThreadInput = z.infer<typeof createThreadInputSchema>;
export const replyThreadInputSchema = z.strictObject({ workingCopyId: idSchema, threadId: idSchema, expectedThreadVersion: z.number().int().positive(), body: z.string().trim().max(100000).default(''), ...inlineAttachmentFields, requirements: threadRequirementsSchema.optional() }).refine(input => Boolean(input.body || input.attachmentIds?.length || input.inlineAttachments?.length), 'Provide text or a review attachment');
export type ReplyThreadInput = z.infer<typeof replyThreadInputSchema>;
export const setThreadStatusInputSchema = z.strictObject({ workingCopyId: idSchema, threadId: idSchema, expectedThreadVersion: z.number().int().positive(), status: z.enum(['open', 'resolved']) });
export type SetThreadStatusInput = z.infer<typeof setThreadStatusInputSchema>;
export const deleteThreadInputSchema = z.strictObject({ workingCopyId: idSchema, threadId: idSchema, expectedThreadVersion: z.number().int().positive() });
export type DeleteThreadInput = z.infer<typeof deleteThreadInputSchema>;
export interface DeleteThreadResult { deleted: true; threadId: string; workingCopyId: string; artboardId: string }
export const markAddressedInputSchema = z.strictObject({ workingCopyId: idSchema, threadId: idSchema, expectedThreadVersion: z.number().int().positive(), contentRevision: revisionSchema, validationId: idSchema, captureIds: z.array(idSchema).max(1000), summary: z.string().trim().min(1).max(100000), limitations: z.array(z.string().trim().min(1).max(4096)).max(100).optional() });
export type MarkAddressedInput = z.infer<typeof markAddressedInputSchema>;
export const commentQuerySchema = z.strictObject({ threadId: idSchema.optional(), waitForOriginals: z.boolean().optional(), workingCopyId: idSchema, artboardId: idSchema.optional(), pageId: idSchema.optional(), status: z.enum(['open', 'addressed', 'resolved']).optional(), cursor: z.string().max(4096).optional(), limit: z.number().int().min(1).max(200).optional() });
export type CommentQuery = z.infer<typeof commentQuerySchema>;
export const resolveAnchorInputSchema = z.strictObject({ workingCopyId: idSchema, anchor: anchorSchema, renderId: idSchema });
export type ResolveAnchorInput = z.infer<typeof resolveAnchorInputSchema>;
export const attachmentInputSchema = z.strictObject({ workingCopyId: idSchema, captureId: idSchema });
export type AttachmentInput = z.infer<typeof attachmentInputSchema>;
export const anchorMapSchema = z.strictObject({ schemaVersion: z.literal(1), mappings: z.array(z.strictObject({ from: anchorSchema, to: anchorSchema, author: z.enum(['human', 'agent']), reason: z.string().trim().min(1) })) });
export type AnchorMap = z.infer<typeof anchorMapSchema>;
export interface CommentItem { thread: Thread; anchorStatus: AnchorResolution }
export interface CommentList { projectId: string; workingCopyId: string; contentRevision: string; threads: CommentItem[]; attachments?: ReviewImage[]; coverage: Coverage; warnings: Diagnostic[]; nextCursor?: string }
export interface ReviewResource { bytes: Uint8Array; mimeType: string; name: string }
export interface ReviewEvidencePort {
  getRender(renderId: string): Promise<RenderRecord>;
  inspectDom: RendererService['inspectDom'];
  getCapture(captureId: string): Promise<CaptureRef>;
  getValidation(workingCopyId: string, validationId: string): Promise<ValidationReport>;
  readResource(id: string): Promise<ReviewResource>;
  captureRegion?: RendererService['captureRegion'];
  captureArtboard?: RendererService['captureArtboard'];
  currentRender?(input: RenderRequest): Promise<RenderRecord | undefined>;
}
export interface ReviewService {
  openThreads?(workingCopyId: string): Promise<Thread[]>;
  uploadReviewImage?(input: (ReviewImageInput & { workingCopyId: string })): Promise<ReviewImage>;
  resolveReviewImages?(workingCopyId: string, ids?: string[], inline?: ReviewImageInput[]): Promise<ReviewImage[]>;
  acquireMutationLease(workingCopyId: string, portable?: { checkDeadline(): void }): Promise<(movedRoot?: string) => Promise<void>>;
  listComments(input: CommentQuery): Promise<CommentList>;
  getThread(workingCopyId: string, threadId: string): Promise<Thread>;
  ensureOriginal(workingCopyId: string, thread: Thread): Promise<Thread>;
  createThread(input: CreateThreadInput, actor: ReviewActor): Promise<Thread>;
  replyThread(input: ReplyThreadInput, actor: ReviewActor): Promise<Thread>;
  setThreadStatus(input: SetThreadStatusInput, actor: ReviewActor): Promise<Thread>;
  deleteThread(input: DeleteThreadInput, actor: ReviewActor): Promise<DeleteThreadResult>;
  purgeArtboardThreads(workingCopyId: string, artboardIds: readonly string[], actor: ReviewActor): Promise<string[]>;
  markAddressed(input: MarkAddressedInput, actor: ReviewActor): Promise<Thread>;
  resolveAnchor(input: ResolveAnchorInput): Promise<AnchorResolution>;
  resolveThreadAnchor(workingCopyId: string, thread: Thread, renderId: string): Promise<AnchorResolution>;
  putAttachment(input: AttachmentInput): Promise<CaptureRef>;
  readResource(id: string): Promise<ReviewResource>;
}
