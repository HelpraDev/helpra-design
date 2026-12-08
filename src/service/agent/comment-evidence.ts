import { lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { dispatchIdSchema } from '../../contracts/agent-targets.js';
import type { DeliveryEvidence } from '../../contracts/agent-delivery.js';
import type { AgentCommentDispatchPayload } from '../../embed/types.js';
import { atomicProjectWrite, resolveProjectPath } from '../../project/paths.js';
import { reviewImageExtension, reviewImageMime } from '../../review/image-bytes.js';
import { inlineCode } from './comment-markdown.js';
import { MAX_DISPATCH_IMAGE_BYTES } from './payload.js';

const buckets = { orca: 'orca-comment-images', t3code: 't3code-comment-images' } as const;
type Bucket = keyof typeof buckets;
export const commentImageTtl = 24 * 60 * 60 * 1000;
const activeDirectories = new Set<string>();
const cacheEntry = /^dsp_[a-f0-9]{32}-[a-zA-Z0-9]{6}$/;

export async function sweepCommentImages(directory: string, bucket: Bucket, now = Date.now()): Promise<void> {
  try {
    const cache = await resolveProjectPath(directory, buckets[bucket], { internal: true });
    for (const entry of await readdir(cache, { withFileTypes: true })) {
      if (!entry.isDirectory() || !(cacheEntry.test(entry.name)
        || bucket === 'orca' && dispatchIdSchema.safeParse(entry.name).success)) continue;
      try {
        const copy = await resolveProjectPath(cache, entry.name, { internal: true });
        if (activeDirectories.has(copy)) continue;
        const metadata = await lstat(copy);
        if (metadata.isDirectory() && metadata.mtimeMs < now - commentImageTtl) {
          await rm(copy, { recursive: true, force: true });
        }
      } catch { /* A concurrent sweep or a symlink is not a delivery failure. */ }
    }
  } catch { /* An unavailable image cache must not interrupt delivery. */ }
}

const resourceRef = /^helpra-design:\/\/resources\/[a-zA-Z0-9_.:-]+$/;
type Image = {
  id: string; name: string; mime: 'image/png' | 'image/jpeg' | 'image/webp'; base64?: string; uri?: string;
  savedCapture?: boolean;
};
export type ReadSavedAttachment = (resourceId: string) => Promise<Uint8Array>;
function payloadImages(comment: Partial<AgentCommentDispatchPayload['comment']>, prefix = ''): Image[] {
  const images: Image[] = [];
  if (comment.screenshotPngBase64 || comment.screenshotResourceUri ||
      (!prefix && comment.hasPencilDrawing && !comment.drawingAttachmentId)) {
    images.push({
      id: prefix + 'screenshot', name: prefix + 'C02-screenshot.png', mime: 'image/png',
      base64: comment.screenshotPngBase64, uri: comment.screenshotResourceUri,
    });
  }
  for (const [index, attachment] of (comment.attachments ?? []).entries()) {
    const stem = attachment.fileName.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_. -]/gu, '_').trim().slice(0, 52);
    images.push({
      id: (prefix + attachment.attachmentId).slice(0, 200),
      name: prefix + (index + 1) + '-' + (stem || 'attachment') + '.' + reviewImageExtension[attachment.mimeType],
      mime: attachment.mimeType, base64: attachment.dataBase64, uri: attachment.resourceUri,
      savedCapture: attachment.attachmentId === comment.drawingAttachmentId ||
        (attachment.fileName === 'region.png' && attachment.mimeType === 'image/png'),
    });
  }
  return images;
}

async function verifyImage(bytes: Buffer, image: Image): Promise<boolean> {
  if (bytes.toString('base64') !== image.base64 || reviewImageMime(bytes) !== image.mime) return false;
  try {
    const { default: sharp } = await import('sharp');
    const decoded = sharp(bytes, { limitInputPixels: 24_000_000 });
    const { width, height } = await decoded.metadata();
    if (!width || !height || width * height > 24_000_000) return false;
    await decoded.resize(1, 1, { fit: 'fill' }).raw().toBuffer();
    return true;
  } catch { return false; }
}

export async function prepareCommentEvidence(
  payload: AgentCommentDispatchPayload, stateDir: string, bucket: Bucket, locality: 'same-host' | 'remote' | 'unknown',
  readSavedAttachment?: ReadSavedAttachment,
): Promise<{
  references: string[]; summary: DeliveryEvidence; releaseRejected(): Promise<void>; finish(): void;
}> {
  await sweepCommentImages(stateDir, bucket);
  const pooled = payload.commentPool?.artboards.flatMap(({ threads }) =>
    threads.flatMap(thread => [thread, ...(thread.replies ?? [])]));
  const images = pooled ? pooled.flatMap((message, index) => payloadImages(message, (index + 1) + '-')) : payloadImages(payload.comment);
  let directory: string | undefined;
  let remaining = MAX_DISPATCH_IMAGE_BYTES;
  const references: string[] = [];
  const items: DeliveryEvidence['items'] = [];
  const strict = bucket === 't3code';

  async function materialize(image: Image) {
    if (locality !== 'same-host') return false;
    const savedId = image.savedCapture && /^helpra-design:\/\/resources\/(review_image_[a-f0-9]{64}_[a-f0-9]{64})$/.exec(image.uri ?? '')?.[1];
    const bytes = image.base64 ? Buffer.from(image.base64, 'base64')
      : readSavedAttachment && savedId ? Buffer.from(await readSavedAttachment(savedId)) : undefined;
    if (!bytes) return false;
    if (strict && (bytes.length > remaining || !await verifyImage(bytes, image))) return false;
    try {
      if (!directory) {
        const id = dispatchIdSchema.parse(payload.dispatchId);
        const cache = await resolveProjectPath(stateDir, buckets[bucket], { internal: true });
        await mkdir(cache, { mode: 0o700, recursive: true });
        directory = await mkdtemp(path.join(cache, id + '-'));
        activeDirectories.add(directory);
      }
      await atomicProjectWrite(directory, image.name, bytes, true);
      references.push(inlineCode(path.join(directory, image.name)));
      remaining -= bytes.length;
      return true;
    } catch (error) {
      if (!strict) throw error;
      return false;
    }
  }

  function finish() { if (directory) activeDirectories.delete(directory); }
  async function releaseRejected() {
    finish();
    if (directory) await rm(directory, { recursive: true, force: true });
  }

  try {
    for (const image of images) {
      let mode: DeliveryEvidence['items'][number]['mode'] = 'unavailable';
      if (await materialize(image)) mode = 'local-path';
      else if (image.uri && (!strict || resourceRef.test(image.uri))) {
        references.push(inlineCode(image.name) + ' ' + inlineCode(image.uri));
        mode = 'mcp-resource';
      }
      items.push({ id: image.id, mode });
    }
  } catch (error) {
    await releaseRejected();
    throw error;
  }
  const screenshot = items.find(item => item.id === 'screenshot');
  return {
    references, summary: { screenshot: !screenshot ? 'not-captured' : screenshot.mode === 'unavailable' ? 'unavailable' : 'available', items },
    releaseRejected, finish,
  };
}
