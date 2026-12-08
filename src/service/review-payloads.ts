import { DesignError } from '../contracts/common.js';
import type { ArtboardApprovalItem, SetArtboardApprovalInput } from '../contracts/artboard-approval.js';
import type { ReviewImage, ReviewImageInput } from '../contracts/review-image.js';
import type { ArtboardCaptureOverlay, CommentPin } from '../contracts/render.js';
import type { ReviewService, Thread } from '../contracts/review.js';

export async function loadReviewImages(review: ReviewService, workingCopyId: string, ids?: string[], inline?: ReviewImageInput[]): Promise<ReviewImage[]> {
  if (!ids?.length && !inline?.length) return [];
  if (!review.resolveReviewImages) throw new DesignError('service_unavailable', 'Review images are unavailable');
  return review.resolveReviewImages(workingCopyId, ids, inline);
}

export function approvalImages<T extends ArtboardApprovalItem>(review: ReviewService, workingCopyId: string, items: T[]): Promise<T[]> {
  return Promise.all(items.map(async item => {
    if (!item.approval?.attachmentIds?.length) return item;
    const { attachmentIds, ...approval } = item.approval;
    const attachments: ReviewImage[] = [];
    for (const id of new Set(attachmentIds)) {
      try {
        attachments.push(...await loadReviewImages(review, workingCopyId, [id]));
      } catch (error) {
        if (!(error instanceof DesignError) || error.code !== 'missing_reference') throw error;
      }
    }
    return { ...item, attachments, approval: {
      ...approval, attachments, ...(attachments.length ? { attachmentIds: attachments.map(image => image.id) } : {}),
    } };
  }));
}

export async function approvalImageIds(review: ReviewService, input: SetArtboardApprovalInput): Promise<SetArtboardApprovalInput> {
  const { inlineAttachments, ...approval } = input;
  if (input.status === null && (input.attachmentIds?.length || inlineAttachments?.length)) {
    throw new DesignError('invalid_input', 'Attachments require an approval status');
  }
  const images = await loadReviewImages(review, input.workingCopyId, input.attachmentIds, inlineAttachments);
  return images.length ? { ...approval, attachmentIds: images.map(image => image.id) } : approval;
}

export async function captureOverlay(review: ReviewService, workingCopyId: string, board: string, includeDrawing?: boolean, includePins?: boolean): Promise<ArtboardCaptureOverlay | undefined> {
  if (!includeDrawing && !includePins) return undefined;
  const threads: Thread[] = review.openThreads ? await review.openThreads(workingCopyId) : [];
  if (!review.openThreads) {
    let cursor: string | undefined;
    do {
      const page = await review.listComments({ workingCopyId, cursor, limit: 200, status: 'open', waitForOriginals: false });
      threads.push(...page.threads.map(({ thread }) => thread));
      cursor = page.nextCursor;
    } while (cursor);
  }
  threads.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const layers = includeDrawing ? threads.flatMap(thread =>
    thread.drawingGeometry?.layers.filter(layer => layer.artboardId === board) ?? []) : [];
  const drawingStrokes = layers.flatMap(layer => layer.strokes);
  const drawingTexts = layers.flatMap(layer => layer.texts ?? []);
  const pins: CommentPin[] = [];
  if (includePins) for (const thread of threads) {
    if (thread.target.artboardId !== board) continue;
    const rect = thread.target.rect;
    const point = thread.drawingGeometry?.pin ?? thread.target.hints?.relativePoint
      ?? (rect ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : undefined);
    if (point) pins.push({ x: point.x, y: point.y, number: pins.length + 1 });
  }
  return { drawingStrokes, drawingTexts, pins };
}


export async function openSketchThreadCounts(review: ReviewService, workingCopyId: string): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  for (const thread of await review.openThreads?.(workingCopyId) ?? []) {
    for (const layer of thread.drawingGeometry?.layers ?? []) result.set(layer.artboardId, (result.get(layer.artboardId) ?? 0) + 1);
  }
  return result;
}
