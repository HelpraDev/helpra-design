import { browserSha256 } from './browser-sha256.js';
import { MAX_REVIEW_ATTACHMENTS, MAX_REVIEW_IMAGE_BYTES, reviewImageMimeSchema, reviewImageSchema,
  type ReviewImage, type ReviewImageInput } from '../contracts/review-image.js';
import { ApiError } from './ApiError.js';
import { errorMessage, type DesignClient } from './api.js';
import { commentAttachmentTimeoutMs, withCommentDeadline } from './commentDeadline.js';
import { localized } from './localizedCopy.js';

type ImageReceipt = Pick<ReviewImage, 'id' | 'attachmentId' | 'mimeType' | 'sha256' | 'byteLength'>;

function sameReviewImage(expected: ImageReceipt, actual: ImageReceipt): boolean {
  return actual.id === expected.id && actual.attachmentId === expected.attachmentId && actual.sha256 === expected.sha256 &&
    actual.mimeType === expected.mimeType && actual.byteLength === expected.byteLength;
}

export function confirmCommentAttachments(expected: readonly ReviewImage[], confirmed: readonly ReviewImage[]): boolean {
  const remaining = new Map(expected.map(image => [image.attachmentId, image]));
  if (confirmed.length !== remaining.size) return false;
  for (const image of confirmed) {
    const match = remaining.get(image.attachmentId);
    if (!match || !sameReviewImage(match, image)) return false;
    remaining.delete(image.attachmentId);
  }
  return true;
}

export async function encodeReviewImage(file: File, mimeType: ReviewImageInput['mimeType']) {
  const bytes = await file.arrayBuffer();
  const sha256 = Array.from(await browserSha256(new Uint8Array(bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
  const id = 'att_' + sha256;
  const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice('image/'.length);
  const fileName = (file.name || `screenshot.${extension}`).replace(/[\\/]/g, '_').slice(0, 160);
  const input = { fileName, mimeType, base64: base64Encode(new Uint8Array(bytes)) };
  return { input, receipt: { id, attachmentId: id, mimeType, sha256, byteLength: bytes.byteLength } };
}

function base64Encode(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

function unconfirmedUpload() {
  return localized('Сервис не подтвердил загрузку вложений. Повторите попытку.');
}

function isTimeout(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === 'TimeoutError';
}

async function stageImage(client: DesignClient, workingCopyId: string, input: ReviewImageInput, expected: ImageReceipt, parent?: AbortSignal) {
  const upload = () => withCommentDeadline(commentAttachmentTimeoutMs, signal =>
    client.operation('design_upload_review_attachment', { workingCopyId, ...input }, reviewImageSchema, signal), parent);
  const image = await upload().catch((reason: unknown) => {
    parent?.throwIfAborted();
    // A disconnected request may already have stored the blob. Replaying the same bytes is idempotent.
    if (isTimeout(reason) || reason instanceof ApiError && (reason.code === 'service_unavailable' || (reason.status ?? 0) >= 500)) return upload();
    throw reason;
  });
  parent?.throwIfAborted();
  if (!sameReviewImage(expected, image)) throw new ApiError('invalid_response', unconfirmedUpload());
  return image;
}

export type RejectedReviewFile = {
  file: File;
  reason: 'limit' | 'mime' | 'size' | 'upload';
  message: string;
  attachmentId?: string;
};

export function mergeRejectedReviewFiles(previous: RejectedReviewFile[], rejected: RejectedReviewFile[], images: ReviewImage[], attempted: readonly File[]) {
  const ids = new Set(images.map(image => image.attachmentId));
  const retried = new Set(attempted);
  const files = new Map([...previous.filter(item => !retried.has(item.file)), ...rejected].map(item => [item.attachmentId ?? item.file, item]));
  return [...files.values()].filter(item => !item.attachmentId || !ids.has(item.attachmentId));
}

export async function uploadReviewFiles(client: DesignClient, workingCopyId: string, files: readonly File[], {
  existing = [], reservedSlots = 0, signal, keepDraftPreview = false,
}: { existing?: readonly ReviewImage[]; reservedSlots?: number; signal?: AbortSignal; keepDraftPreview?: boolean } = {}) {
  const uploaded: ReviewImage[] = [];
  const rejected: RejectedReviewFile[] = [];
  const known = new Set(existing.map(image => image.attachmentId));
  const seen = new Set(known);
  for (const file of files) {
    signal?.throwIfAborted();
    const mime = reviewImageMimeSchema.safeParse(file.type);
    if (!mime.success) {
      rejected.push({ file, reason: 'mime', message: localized('Поддерживаются только изображения PNG, JPG и WebP.') });
      continue;
    }
    if (file.size <= 0 || file.size > MAX_REVIEW_IMAGE_BYTES) {
      rejected.push({ file, reason: 'size', message: localized('Размер изображения не должен превышать 10 МБ.') });
      continue;
    }
    let attachmentId: string | undefined;
    try {
      const { input, receipt } = await withCommentDeadline(commentAttachmentTimeoutMs, () => encodeReviewImage(file, mime.data), signal);
      attachmentId = receipt.attachmentId;
      if (seen.has(attachmentId)) continue;
      seen.add(attachmentId);
      if (known.size + reservedSlots >= MAX_REVIEW_ATTACHMENTS) {
        rejected.push({ file, reason: 'limit', attachmentId, message: localized('Можно прикрепить не более %1 изображений.', MAX_REVIEW_ATTACHMENTS) });
        continue;
      }
      const result = await stageImage(client, workingCopyId, input, receipt, signal);
      uploaded.push(keepDraftPreview ? { ...result, url: `data:${input.mimeType};base64,${input.base64}` } : result);
      known.add(attachmentId);
    } catch (reason) {
      signal?.throwIfAborted();
      rejected.push({ file, reason: 'upload', attachmentId, message: isTimeout(reason) ? unconfirmedUpload() : errorMessage(reason) });
    }
  }
  return { uploaded, rejected };
}

export async function restageDraftAttachments(client: DesignClient, workingCopyId: string, images: ReviewImage[], signal?: AbortSignal) {
  for (const image of images) {
    // External manual uploads keep their original bytes as a draft-only preview.
    const prefix = `data:${image.mimeType};base64,`;
    if (!image.url.startsWith(prefix)) continue;
    await stageImage(client, workingCopyId, {
      fileName: image.fileName, mimeType: image.mimeType, base64: image.url.slice(prefix.length),
    }, image, signal);
  }
}
