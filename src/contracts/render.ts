import { compareAgainstSchema, interactionsSchema, visualDiffSchema, type CaptureInteractions, type VisualDiff } from './visual-replay.js';
import { dsThemeIdSchema } from './design-system-themes.js';
import { z } from 'zod';
import { diagnosticSchema, hashSchema, idSchema, rectSchema, relativePathSchema, revisionSchema, viewportSchema, type Diagnostic, type Rect, type Viewport } from './common.js';
import type { DrawingStroke, DrawingText } from './review.js';
import type { Artboard } from './project.js';

import {
 enableLazyTreeSchema, highlightDomSchema, inspectionReadySchema, lazyTreeEnabledSchema, nodeStylesResultSchema,
 queryNodeStylesSchema, querySpacingSchema, selectDomSchema, spacingHoverSchema, spacingResultSchema, treeDirtySchema,
} from './render-inspection.schemas.js';

import { domNodeSchema, queryTreeRequestSchema, queryTreeResponseSchema, type SourceLocation } from './render-tree.schemas.js';

export * from './render-inspection.schemas.js';
export * from './render-tree.schemas.js';

export const renderRequestSchema = z.strictObject({ workingCopyId: idSchema, artboardId: idSchema, contentRevision: revisionSchema.optional(), theme: dsThemeIdSchema.optional(), scenario: idSchema.optional(), viewport: viewportSchema.optional() });
export type RenderRequest = z.infer<typeof renderRequestSchema>;
export const renderRecordSchema = z.strictObject({ renderId: idSchema, projectId: idSchema, workingCopyId: idSchema, artboardId: idSchema, contentRevision: revisionSchema, requestedRevision: revisionSchema.optional(), visibilityVersion: z.number().int().positive().optional(), gitCommit: z.string().optional(), theme: dsThemeIdSchema, scenario: z.string(), viewport: viewportSchema, rendererVersion: z.string(), dependencyDigest: hashSchema, dependencyPaths: z.array(relativePathSchema).optional(), emptySketch: z.literal(true).optional(), status: z.enum(['ready', 'stale', 'failed']), previewUrl: z.string().url().optional(), previewExpiresAt: z.iso.datetime().optional(), displayLeaseKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(), channelId: z.string(), previousRenderId: idSchema.optional(), diagnostics: z.array(diagnosticSchema), createdAt: z.string(),
 // A live preview deferred its checkpoint. An explicit review action may save its exact revision.
 snapshotDeferred: z.literal(true).optional(),
});
export type RenderRecord = z.infer<typeof renderRecordSchema>;
export type RenderScene = Pick<RenderRecord, 'theme' | 'scenario' | 'viewport'>;
export function defaultArtboardScene(artboard: Artboard): RenderScene {
 return { theme: artboard.theme, scenario: artboard.scenario.id, viewport: artboard.viewport };
}
export interface DomNode { id: string; nodeId?: string; instanceId?: string; componentId?: string; variant?: string; tag: string; text: string; ownText?: string; ownTextTruncated?: boolean; parentId?: string; rect: Rect; source?: SourceLocation; tokens: string[]; mapping: 'explicit' | 'unknown' }
export const MAX_INSPECTED_NODES = 10000;
export interface DomInspection { renderId: string; contentRevision: string; nodes: DomNode[]; warnings: Diagnostic[]; documentSize?: Viewport; truncated?: boolean }
export interface InspectDomInput {
 renderId: string;
 nodeId?: string;
 instanceId?: string;
 scroll?: { x: number; y: number };
}
export interface ResourceRef { id: string; url: string }
export interface ResourceData { bytes: Uint8Array; mimeType: string; name: string }
export const renderAnnotationSchema = z.strictObject({ rect: rectSchema, label: z.string().min(1).max(80), threadId: idSchema.optional(), threadVersion: z.number().int().positive().optional() });
export type RenderAnnotation = z.infer<typeof renderAnnotationSchema>;
export interface AnnotationSet { annotations: RenderAnnotation[]; warnings: Diagnostic[] }
export interface AnnotationSnapshot {
 resolve(record: RenderRecord): Promise<AnnotationSet>;
 scenes(artboard: Artboard): readonly RenderScene[];
}
export type AnnotationProvider = (workingCopyId: string) => Promise<AnnotationSnapshot>;
export interface CaptureRef { interactions?: CaptureInteractions; visualDiff?: VisualDiff; workingCopyId?: string; annotations?: RenderAnnotation[]; id: string; mimeType: 'image/png'; width: number; height: number; contentRevision: string; renderId: string; artboardId: string; theme: string; scenario: string; viewport: Viewport; rect?: Rect; scale: number; mode: 'scenario-replay' | 'managed-tab-exact'; reproducible: boolean; warnings: Diagnostic[]; resource: ResourceRef; sha256: string }
export const captureRefSchema = z.strictObject({ interactions: interactionsSchema.optional(), visualDiff: visualDiffSchema.optional(), workingCopyId: idSchema.optional(), annotations: z.array(renderAnnotationSchema).optional(), id: idSchema, mimeType: z.literal('image/png'), width: z.number().int().positive(), height: z.number().int().positive(), contentRevision: revisionSchema, renderId: idSchema, artboardId: idSchema, theme: dsThemeIdSchema, scenario: z.string(), viewport: viewportSchema, rect: rectSchema.optional(), scale: z.number().positive(), mode: z.enum(['scenario-replay', 'managed-tab-exact']), reproducible: z.boolean(), warnings: z.array(diagnosticSchema), resource: z.strictObject({ id: idSchema, url: z.string() }), sha256: z.string() });
export const screenshotArtboardInputSchema = renderRequestSchema.extend({ interactions: interactionsSchema.optional(), compareAgainst: compareAgainstSchema.optional(), fullPage: z.boolean().optional(), scale: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(), annotations: z.boolean().optional(), includePencilOverlay: z.boolean().optional(), includeCommentPins: z.boolean().optional() });
export type ScreenshotArtboardInput = z.infer<typeof screenshotArtboardInputSchema>;
export const screenshotRegionInputSchema = z.strictObject({ workingCopyId: idSchema, renderId: idSchema, selectionId: idSchema.optional(), rect: rectSchema.optional(), scale: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(), padding: z.number().nonnegative().max(2048).optional() }).refine((input) => Boolean(input.rect) !== Boolean(input.selectionId), 'Choose exactly one rect or selectionId');
export type ScreenshotRegionInput = z.infer<typeof screenshotRegionInputSchema>;
export const screenshotCommentInputSchema = z.strictObject({ workingCopyId: idSchema, threadId: idSchema, mode: z.enum(['original', 'current']), padding: z.number().nonnegative().max(2048).optional(), includeDrawing: z.boolean().optional(), artboardId: idSchema.optional() });
export type ScreenshotCommentInput = z.infer<typeof screenshotCommentInputSchema>;
export interface CommentPin { x: number; y: number; number: number }
export interface ArtboardCaptureOverlay extends CaptureRegionInternalOptions {
  pins: readonly CommentPin[];
}
export interface CaptureRegionInternalOptions {
  drawingStrokes?: readonly DrawingStroke[];
  drawingTexts?: readonly DrawingText[];
}
export const exportInputSchema = z.strictObject({ workingCopyId: idSchema, contentRevision: revisionSchema.optional(), format: z.enum(['png', 'pdf', 'html', 'source']), scope: z.strictObject({ kind: z.enum(['artboards', 'page', 'canvas', 'project']), ids: z.array(idSchema).min(1).optional() }), scale: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(), annotations: z.boolean().optional() });
export type ExportInput = z.infer<typeof exportInputSchema>;
export interface ExportResult { id: string; format: ExportInput['format']; contentRevision: string; files: { name: string; mimeType: string; resource: ResourceRef; sha256: string; artboardId?: string }[]; mapping: { file: string; artboardId: string; renderId: string }[]; warnings: Diagnostic[] }
export interface VerifySavedRenderOptions { emptyArtboards?: readonly string[]; signal?: AbortSignal }

export interface RendererService {
 render(input: RenderRequest, signal?: AbortSignal): Promise<RenderRecord>;
 getRender(renderId: string): Promise<RenderRecord>;
 inspectDom(input: InspectDomInput, signal?: AbortSignal): Promise<DomInspection>;
 prepareCommentGeometry?(input: Pick<InspectDomInput, 'renderId' | 'scroll'>, signal?: AbortSignal): Promise<void>;
 captureArtboard(input: ScreenshotArtboardInput, overlay?: ArtboardCaptureOverlay): Promise<CaptureRef>;
 captureRegion(input: ScreenshotRegionInput, internal?: CaptureRegionInternalOptions): Promise<CaptureRef>;
 getCapture(id: string): Promise<CaptureRef>;
 readResource(id: string): Promise<ResourceData>;
 sourceResource(input: { workingCopyId: string; contentRevision: string; path: string; bytes: Uint8Array; mimeType: string }): Promise<ResourceRef>;
 exportProject(input: ExportInput): Promise<ExportResult>;
 invalidate(input: { workingCopyId: string; contentRevision: string; artboardIds: string[] }): Promise<void>;
 close(): Promise<void>;
}

export const PREVIEW_PROTOCOL = 'helpra-design-preview' as const;
export const previewModeSchema = z.enum(['view', 'inspect', 'comment']);
export type PreviewMode = z.infer<typeof previewModeSchema>;
export const MARQUEE_DRAG_SLOP = 8;
const previewMarqueeSchema = z.strictObject({
 phase: z.enum(['start', 'move', 'end', 'cancel']), pointerId: z.number().int().nonnegative(),
 clientX: z.number().finite(), clientY: z.number().finite(), shiftKey: z.boolean(),
 occurredAt: z.number().finite().positive().optional(),
 startedAt: z.number().finite().positive().optional(),
});
export type PreviewMarquee = z.infer<typeof previewMarqueeSchema>;
export const previewPanSchema = z.strictObject({
 origin: z.strictObject({ clientX: z.number().finite(), clientY: z.number().finite() }).optional(),
 phase: z.enum(['start', 'move', 'end', 'cancel']), pointerId: z.number().int().nonnegative(), button: z.union([z.literal(0), z.literal(1), z.literal(2)]),
 buttons: z.number().int().min(0).max(31), screenX: z.number().finite(), screenY: z.number().finite(),
}).refine((pan) => pan.phase === 'end' || pan.phase === 'cancel' || (pan.buttons & previewPanButtonMask(pan.button)) !== 0, 'Pan button must remain pressed');
export type PreviewPan = z.infer<typeof previewPanSchema>;
export const previewPanButtonMask = (button: number) => button === 1 ? 4 : button === 2 ? 2 : 1;
export const previewZoomWheelSchema = z.strictObject({
 deltaY: z.number().finite(), deltaMode: z.union([z.literal(0), z.literal(1), z.literal(2)]),
 clientX: z.number().finite(), clientY: z.number().finite(), screenX: z.number().finite(), screenY: z.number().finite(),
});
export type PreviewZoomWheel = z.infer<typeof previewZoomWheelSchema>;
export const previewContextMenuSchema = z.strictObject({
 clientX: z.number().finite(), clientY: z.number().finite(),
 input: z.enum(['keyboard', 'pointer']).default('pointer'),
 editableTarget: z.boolean(),
 selectedText: z.string().max(65536),
 menuId: idSchema.optional(),
 editableReadOnly: z.boolean().optional(),
 editableHasSelection: z.boolean().optional(),
 selectionTruncated: z.boolean().optional(),
});
export type PreviewContextMenu = z.infer<typeof previewContextMenuSchema>;
export const previewEditActionSchema = z.strictObject({
 action: z.enum(['cut', 'copy', 'paste', 'selectAll']),
 text: z.string().max(65536).optional(),
 menuId: idSchema.optional(),
});
export type PreviewEditAction = z.infer<typeof previewEditActionSchema>;
const wheelNumber = z.number().finite().min(-1_000_000).max(1_000_000);
export const previewWheelSchema = z.strictObject({
 pointerSequence: z.number().int().nonnegative().optional(), occurredAt: z.number().finite().nonnegative().optional(),
 deltaX: wheelNumber, deltaY: wheelNumber, deltaMode: z.union([z.literal(0), z.literal(1), z.literal(2)]),
 clientX: wheelNumber, clientY: wheelNumber, screenX: wheelNumber, screenY: wheelNumber, ctrlKey: z.boolean(), metaKey: z.boolean(),
});
export type PreviewWheel = z.infer<typeof previewWheelSchema>;
const nodeSelectorSchema = z.strictObject({ nodeId: z.string().min(1).max(200), instanceId: z.string().max(200).optional() });
const envelope = { protocol: z.literal(PREVIEW_PROTOCOL), version: z.literal(1), channelId: z.string().min(1), renderId: idSchema };
const previewStatusRequest = z.strictObject({ requestId: idSchema });
const previewStatusResponse = previewStatusRequest.extend({
 error: z.enum(['Preview script error.', 'Unhandled promise rejection in preview.']).nullable(),
});
export const previewCaptureRequestSchema = previewStatusRequest.extend({
 rect: z.strictObject({ x: z.number().finite(), y: z.number().finite(), width: z.number().positive(), height: z.number().positive() }),
 scale: z.union([z.literal(1), z.literal(2)]),
});
export type PreviewCaptureRequest = z.infer<typeof previewCaptureRequestSchema>;
const previewCaptureResponse = previewStatusRequest.extend({
 png: z.instanceof(Blob).refine(blob => blob.type === 'image/png' && blob.size > 0 && blob.size <= 16 * 1024 * 1024).nullable(),
});
export const previewTransitionRuleSchema = z.strictObject({
 id: idSchema,
 nodeId: z.string().min(1).max(200).optional(),
 instanceId: z.string().min(1).max(200).optional(),
 selector: z.string().min(1).max(500).optional(),
 targetArtboardId: idSchema,
 targetName: z.string().min(1).max(200),
 label: z.string().min(1).max(200).optional(),
});
export type PreviewTransitionRule = z.infer<typeof previewTransitionRuleSchema>;
export const previewTransitionSetSchema = z.strictObject({
 transitions: z.array(previewTransitionRuleSchema).max(200),
 targets: z.record(z.string(), z.string().max(200)),
});
export type PreviewTransitionSet = z.infer<typeof previewTransitionSetSchema>;
export const previewNavigateArtboardSchema = z.strictObject({
 targetArtboardId: idSchema,
 transitionId: idSchema.optional(),
 label: z.string().max(200).optional(),
 triggerKind: z.enum(['explicit', 'declarative']),
 instant: z.boolean().optional(),
});
export type PreviewNavigateArtboard = z.infer<typeof previewNavigateArtboardSchema>;
const transitionHintTime = z.strictObject({ shownAt: z.number().finite().positive() });
export const previewCommandSchema = z.discriminatedUnion('type', [
 z.strictObject({ ...envelope, type: z.literal('capture-preview'), payload: previewCaptureRequestSchema }),
 z.strictObject({ ...envelope, type: z.literal('cancel-preview-capture'), payload: previewCaptureRequestSchema.pick({ requestId: true }) }),
 z.strictObject({ ...envelope, type: z.literal('query-preview-status'), payload: previewStatusRequest }),
 z.strictObject({ ...envelope, type: z.literal('mode'), payload: z.strictObject({ mode: previewModeSchema, marqueeDragSlop: z.literal(MARQUEE_DRAG_SLOP).optional(), fullscreenNavigation: z.literal(true).optional() }) }),
 z.strictObject({ ...envelope, type: z.literal('set-transitions'), payload: previewTransitionSetSchema }),
 z.strictObject({ ...envelope, type: z.literal('dismiss-transition-hint'), payload: transitionHintTime }),
 z.strictObject({ ...envelope, type: z.literal('select'), payload: nodeSelectorSchema }),
 z.strictObject({ ...envelope, type: z.literal('highlight'), payload: nodeSelectorSchema.nullable() }),
 z.strictObject({ ...envelope, type: z.literal('enable-pan-origin'), payload: z.strictObject({}) }),
 z.strictObject({ ...envelope, type: z.literal('enable-wheel-tracking'), payload: z.strictObject({}) }),
 z.strictObject({ ...envelope, type: z.literal('enable-lazy-tree'), payload: enableLazyTreeSchema }),
 z.strictObject({ ...envelope, type: z.literal('select-dom'), payload: selectDomSchema }),
 z.strictObject({ ...envelope, type: z.literal('highlight-dom'), payload: highlightDomSchema }),
 z.strictObject({ ...envelope, type: z.literal('pick-comment'), payload: z.strictObject({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative(), pickId: idSchema }) }),
 z.strictObject({ ...envelope, type: z.literal('reveal-comment-point'), payload: z.strictObject({ x: z.number().finite(), y: z.number().finite() }) }),
 z.strictObject({ ...envelope, type: z.literal('query-tree'), payload: queryTreeRequestSchema }),
 z.strictObject({ ...envelope, type: z.literal('query-node-styles'), payload: queryNodeStylesSchema }),
 z.strictObject({ ...envelope, type: z.literal('query-spacing'), payload: querySpacingSchema }),
 z.strictObject({ ...envelope, type: z.literal('query-rect'), payload: nodeSelectorSchema.extend({ requestId: z.string().max(200) }) }),
 z.strictObject({ ...envelope, type: z.literal('edit-action'), payload: previewEditActionSchema }),
 z.strictObject({ ...envelope, type: z.literal('set-scenario'), payload: z.strictObject({ scenario: idSchema }) }),
]);
export const previewEventSchema = z.discriminatedUnion('type', [
 z.strictObject({ ...envelope, type: z.literal('preview-capture'), payload: previewCaptureResponse }),
 z.strictObject({ ...envelope, type: z.literal('transition-hint-shown'), payload: transitionHintTime }),
 z.strictObject({ ...envelope, type: z.literal('preview-loading'), payload: previewStatusRequest }),
 z.strictObject({ ...envelope, type: z.literal('preview-status'), payload: previewStatusResponse }),
 z.strictObject({ ...envelope, type: z.literal('cancel-comment'), payload: z.strictObject({}) }),
 z.strictObject({ ...envelope, type: z.literal('canvas-selection'), payload: z.enum(['toggle', 'all']) }),
 z.strictObject({ ...envelope, type: z.literal('preview-click'), payload: z.null() }),
 z.strictObject({ ...envelope, type: z.literal('preview-hover'), payload: z.boolean() }),
 z.strictObject({ ...envelope, type: z.literal('marquee'), payload: previewMarqueeSchema }),
 z.strictObject({ ...envelope, type: z.literal('pan'), payload: previewPanSchema }),
 z.strictObject({ ...envelope, type: z.literal('contextmenu'), payload: previewContextMenuSchema }),
 z.strictObject({ ...envelope, type: z.literal('zoom-wheel'), payload: previewZoomWheelSchema }),
 z.strictObject({ ...envelope, type: z.literal('wheel'), payload: previewWheelSchema }),
 z.strictObject({ ...envelope, type: z.literal('document-prepared'), payload: z.null() }),
 z.strictObject({ ...envelope, type: z.literal('ready'), payload: z.strictObject({ scenario: z.string(), complete: z.boolean(), scroll: z.strictObject({ x: z.number().finite(), y: z.number().finite() }).optional() }) }),
 z.strictObject({ ...envelope, type: z.literal('selection'), payload: z.strictObject({ node: domNodeSchema.nullable(), pickId: idSchema.optional(), selector: z.string().max(500).optional(), declarativeTarget: idSchema.optional(), matchedTransitionId: idSchema.optional() }) }),
 z.strictObject({ ...envelope, type: z.literal('navigate-artboard'), payload: previewNavigateArtboardSchema }),
 z.strictObject({ ...envelope, type: z.literal('navigate-back'), payload: z.strictObject({}) }),
 z.strictObject({ ...envelope, type: z.literal('navigate-forward'), payload: z.strictObject({}) }),
 z.strictObject({ ...envelope, type: z.literal('tree'), payload: queryTreeResponseSchema }),
 z.strictObject({ ...envelope, type: z.literal('inspection-ready'), payload: inspectionReadySchema }),
 z.strictObject({ ...envelope, type: z.literal('lazy-tree-enabled'), payload: lazyTreeEnabledSchema }),
 z.strictObject({ ...envelope, type: z.literal('tree-dirty'), payload: treeDirtySchema }),
 z.strictObject({ ...envelope, type: z.literal('node-styles'), payload: nodeStylesResultSchema }),
 z.strictObject({ ...envelope, type: z.literal('spacing-hover'), payload: spacingHoverSchema }),
 z.strictObject({ ...envelope, type: z.literal('spacing'), payload: spacingResultSchema }),
 z.strictObject({ ...envelope, type: z.literal('rect'), payload: z.strictObject({ requestId: z.string(), status: z.enum(['exact', 'missing', 'ambiguous']), rect: rectSchema.optional() }) }),
 z.strictObject({ ...envelope, type: z.literal('interaction-state'), payload: z.strictObject({ mode: previewModeSchema, scroll: z.strictObject({ x: z.number().finite(), y: z.number().finite() }).optional() }) }),
 z.strictObject({ ...envelope, type: z.literal('diagnostic'), payload: z.strictObject({ code: z.string(), message: z.string(), severity: z.enum(['warning', 'error']) }) }),
]);
export type PreviewCommand = z.infer<typeof previewCommandSchema>;
export type PreviewEvent = z.infer<typeof previewEventSchema>;
