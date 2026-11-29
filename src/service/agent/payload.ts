import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { dispatchIdSchema } from '../../contracts/agent-targets.js';
import { DesignError, idSchema } from '../../contracts/common.js';
import type { RendererService } from '../../contracts/render.js';
import { drawingGeometrySchema, type ReviewService, type Thread } from '../../contracts/review.js';
import { reviewImageMimeSchema } from '../../contracts/review-image.js';
import type { AgentCommentDispatchPayload } from '../../embed/types.js';
import { isEmptySketch } from '../../project/artboard-source.js';
import { readSnapshotTopology } from '../../project/snapshot-topology.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import type { DispatchReceipt } from './receipts.js';

const maxEmbeddedBytes = 2 * 1024 * 1024;
const encodedImage = z.base64().max(Math.ceil(maxEmbeddedBytes / 3) * 4);
const webUrl = z.url({ protocol: /^https?$/ });
export const dispatchPayloadSchema = z.strictObject({
  schemaVersion: z.literal(1),
  dispatchId: dispatchIdSchema,
  host: z.enum(['orca', 'desktop', 'local-cli', 'remote-webhook']),
  targetAgentId: z.string().min(1).max(200),
  project: z.strictObject({ projectId: idSchema, workingCopyId: idSchema, name: z.string(), contentRevision: z.string() }),
  artboard: z.strictObject({
    canvasId: idSchema, pageId: idSchema, artboardId: idSchema, name: z.string(),
    viewport: z.strictObject({ width: z.number().positive(), height: z.number().positive() }),
    theme: z.string(), isEmptySketch: z.boolean(), isReference: z.boolean(),
  }),
  comment: z.strictObject({
    threadId: idSchema, threadVersion: z.number().int().positive(), text: z.string().max(100000),
    anchor: z.record(z.string(), z.unknown()), hasPencilDrawing: z.boolean(),
    drawingGeometry: drawingGeometrySchema.optional(),
    screenshotPngBase64: encodedImage.optional(), screenshotResourceUri: z.string().optional(),
    attachments: z.array(z.strictObject({
      attachmentId: idSchema, fileName: z.string(), mimeType: reviewImageMimeSchema,
      url: webUrl, resourceUri: z.string(), dataBase64: encodedImage.optional(),
      width: z.number().positive().optional(), height: z.number().positive().optional(),
    })).max(6).optional(),
  }),
  deepLink: webUrl,
});

export function commentDispatchId(workingCopyId: string, threadId: string, messageId: string): string {
  return 'dsp_' + createHash('sha256').update([workingCopyId, threadId, messageId].join(':')).digest('hex').slice(0, 32);
}

export async function commentPayload(
  workspace: ProjectWorkspace, review: ReviewService, renderer: RendererService,
  origin: string, receipt: DispatchReceipt, thread: Thread, host: AgentCommentDispatchPayload['host'],
): Promise<AgentCommentDispatchPayload> {
  const message = thread.messages.find(item => item.id === receipt.messageId);
  if (!message) throw new DesignError('missing_reference', 'Comment message was not found');
  const { workingCopyId } = receipt;
  const { contentRevision, renderId, theme, viewport } = thread.observed;
  const reader = await workspace.openSnapshot(workingCopyId, contentRevision, { readOnly: true, requireSaved: true });
  const { manifest, topology } = await readSnapshotTopology(reader);
  const board = topology.artboards.find(item => item.value.id === thread.target.artboardId)?.value;
  const page = topology.pages.find(item => item.value.id === board?.pageId)?.value;
  if (!board || !page) throw new DesignError('missing_reference', 'Dispatch artboard was not found in the observed revision');
  const deepLink = new URL('/', origin);
  deepLink.search = new URLSearchParams({ workingCopyId, canvasId: page.canvasId, pageId: page.id, artboardId: board.id, threadId: thread.id }).toString();
  const comment: AgentCommentDispatchPayload['comment'] = {
    threadId: thread.id, threadVersion: thread.threadVersion, text: message.body, anchor: { ...thread.target },
    hasPencilDrawing: Boolean(thread.drawingGeometry),
    ...(thread.drawingGeometry ? { drawingGeometry: thread.drawingGeometry } : {}),
  };
  let remaining = maxEmbeddedBytes;
  if (thread.drawingGeometry && thread.target.rect) {
    const strokes = thread.drawingGeometry.layers.find(layer => layer.artboardId === board.id)?.strokes ?? [];
    const observedRenderId = renderId ?? (await renderer.render({ workingCopyId, artboardId: board.id, contentRevision,
      scenario: thread.observed.scenario, theme, viewport }).catch(() => undefined))?.renderId;
    const screenshot = observedRenderId && await renderer.captureRegion({ workingCopyId, renderId: observedRenderId,
      rect: thread.target.rect, padding: 16 }, { drawingStrokes: strokes }).catch(() => undefined);
    if (screenshot) {
      comment.screenshotResourceUri = `helpra-design://resources/${screenshot.resource.id}`;
      const resource = await renderer.readResource(screenshot.resource.id);
      if (resource.bytes.length <= remaining) {
        comment.screenshotPngBase64 = Buffer.from(resource.bytes).toString('base64');
        remaining -= resource.bytes.length;
      }
    }
  }
  const attachments: NonNullable<AgentCommentDispatchPayload['comment']['attachments']>[number][] = [];
  for (const attachment of message.attachments ?? []) {
    const entry: typeof attachments[number] = {
      attachmentId: attachment.id, fileName: attachment.fileName, mimeType: attachment.mimeType,
      resourceUri: attachment.resourceUri, url: new URL(attachment.url, origin).href,
    };
    if (attachment.byteLength <= remaining) {
      const resource = await review.readResource(attachment.resourceUri.slice('helpra-design://resources/'.length)).catch(() => undefined);
      if (resource && resource.bytes.length <= remaining) {
        entry.dataBase64 = Buffer.from(resource.bytes).toString('base64');
        remaining -= resource.bytes.length;
      }
    }
    attachments.push(entry);
  }
  comment.attachments = attachments;
  return {
    schemaVersion: 1, dispatchId: receipt.dispatchId, host, targetAgentId: receipt.recipient,
    project: { projectId: manifest.projectId, workingCopyId, name: manifest.name, contentRevision },
    artboard: {
      canvasId: page.canvasId, pageId: page.id, artboardId: board.id, name: board.name,
      viewport, theme, isEmptySketch: isEmptySketch(reader, board.entrypoint.path), isReference: Boolean(board.reference?.enabled),
    },
    comment, deepLink: deepLink.href,
  };
}

export async function deliverWebhook(
  config: { url: string; secret: string }, payload: AgentCommentDispatchPayload, request = fetch,
): Promise<string | undefined> {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', config.secret).update(timestamp + '.' + body).digest('hex');
  const response = await request(config.url, {
    method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: {
      'Content-Type': 'application/json', 'Idempotency-Key': payload.dispatchId,
      'X-Helpra-Dispatch-Timestamp': timestamp, 'X-Helpra-Dispatch-Signature': 'sha256=' + signature,
    },
  });
  await response.body?.cancel();
  if (!response.ok) throw new DesignError('service_unavailable', 'Webhook delivery was rejected');
  return response.headers.get('X-Helpra-Message-Id')?.slice(0, 200);
}
