import type { CanvasTaskRequest } from '../../contracts/canvas-task.js';
import { DesignError } from '../../contracts/common.js';
import type { ReviewService } from '../../contracts/review.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import { readSnapshotTopology } from '../../project/snapshot-topology.js';
import { artboardLink } from '../../shared/artboard-links.js';
import { loadReviewImages } from '../review-payloads.js';
import { dispatchPayloadSchema, MAX_DISPATCH_IMAGE_BYTES } from './payload.js';

export async function canvasTaskTargets(workspace: ProjectWorkspace, copy: string, ids: readonly string[], expectedRevision?: string) {
  const reader = await workspace.openSnapshot(copy, undefined, { readOnly: true });
  const { contentRevision } = reader.record;
  if (expectedRevision && contentRevision !== expectedRevision) {
    throw new DesignError('source_conflict', 'The canvas changed before the task was sent.');
  }
  const { manifest, topology } = await readSnapshotTopology(reader);
  const boards = new Map(topology.artboards.map(({ value }) => [value.id, value]));
  const pages = new Map(topology.pages.map(({ value }) => [value.id, value]));
  const targets = ids.map(id => {
    const board = boards.get(id);
    const page = board && pages.get(board.pageId);
    if (!board || !page) throw new DesignError('missing_reference', 'A selected screen is unavailable.');
    return { board, screen: { artboardId: id, pageId: page.id, canvasId: page.canvasId, name: board.name.slice(0, 512) } };
  });
  return { reader, manifest, contentRevision, targets };
}

export async function canvasTaskPayload(workspace: ProjectWorkspace, review: ReviewService, origin: string,
  copy: string, input: CanvasTaskRequest, dispatchId: string, targetAgentId: string) {
  const { manifest, contentRevision, targets } = await canvasTaskTargets(workspace, copy, input.artboardIds, input.expectedRevision);
  const first = targets[0];
  if (!first) throw new DesignError('invalid_input', 'Choose at least one screen.');
  const images = await loadReviewImages(review, copy, input.attachmentIds);
  if (images.reduce((total, image) => total + image.byteLength, 0) > MAX_DISPATCH_IMAGE_BYTES) {
    throw new DesignError('invalid_input', 'The attached images exceed the 2 MiB delivery budget.');
  }
  const attachments = await Promise.all(images.map(async image => {
    const resource = await review.readResource(image.resourceUri.slice('helpra-design://resources/'.length));
    return { attachmentId: image.id, fileName: image.fileName, mimeType: image.mimeType,
      url: new URL(image.url, origin).href, resourceUri: image.resourceUri, dataBase64: Buffer.from(resource.bytes).toString('base64') };
  }));
  const { board, screen } = first;
  return dispatchPayloadSchema.parse({
    schemaVersion: 1, dispatchId, host: 'local-cli', targetAgentId,
    project: { projectId: manifest.projectId, workingCopyId: copy, name: manifest.name, contentRevision },
    artboard: { ...screen, viewport: board.viewport, theme: board.theme, isEmptySketch: false, isReference: Boolean(board.reference?.enabled) },
    comment: { threadId: 'canvas-task-' + input.operationId, threadVersion: 1, text: input.text, anchor: {}, hasPencilDrawing: false, attachments },
    deepLink: artboardLink(new URL('/', origin).href, { workingCopyId: copy, ...screen }),
    canvasTask: { screens: targets.map(item => item.screen) },
  });
}
