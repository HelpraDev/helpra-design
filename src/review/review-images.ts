import { reviewImageExtension, reviewImageMime } from './image-bytes.js';
import { createHash } from 'node:crypto';
import { DesignError } from '../contracts/common.js';
import { MAX_REVIEW_ATTACHMENTS, MAX_REVIEW_IMAGE_BYTES, reviewImageIdSchema, reviewImageSchema, type ReviewImage, type ReviewImageInput } from '../contracts/review-image.js';
import type { ReviewResource } from '../contracts/review.js';
import type { WorkspaceService } from '../contracts/project.js';
import { reviewProject, type ReviewProject } from './project.js';
import { ReviewStore } from './storage.js';

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const imagePrefix = 'review_image_';
const resourcePattern = /^review_image_([a-f0-9]{64})_([a-f0-9]{64})$/;

function resourceLinks(project: ReviewProject, sha256: string) {
  const resourceId = imagePrefix + digest(project.workingCopyId) + '_' + sha256;
  return { url: `/api/resources/${resourceId}`, resourceUri: `helpra-design://resources/${resourceId}` };
}

export class ReviewImages {
  private readonly store: ReviewStore;
  constructor(private readonly workspace: WorkspaceService) { this.store = new ReviewStore(workspace); }

  async put(project: ReviewProject, input: ReviewImageInput): Promise<ReviewImage> {
    const bytes = Buffer.from(input.base64, 'base64');
    if (bytes.length > MAX_REVIEW_IMAGE_BYTES || bytes.toString('base64') !== input.base64 || reviewImageMime(bytes) !== input.mimeType) {
      throw new DesignError('invalid_input', 'Invalid review image encoding, size or file signature');
    }
    const sha256 = digest(bytes);
    const id = 'att_' + sha256;
    const store = this.store.forProject(project);
    const metadata = await store.optional(project.workingCopyId, 'attachments', `${id}.json`);
    if (metadata !== undefined) return (await this.read(project, id)).image;
    const image = {
      id, attachmentId: id, fileName: input.fileName, mimeType: input.mimeType,
      byteLength: bytes.length, sha256, ...resourceLinks(project, sha256),
    };
    await store.write(project.workingCopyId, 'attachments', `${sha256}.${reviewImageExtension[input.mimeType]}`, bytes);
    await store.write(project.workingCopyId, 'attachments', `${id}.json`, JSON.stringify(image));
    return image;
  }

  async resolve(project: ReviewProject, ids: readonly string[] = [], inline: readonly ReviewImageInput[] = []): Promise<ReviewImage[]> {
    if (new Set(ids).size + inline.length > MAX_REVIEW_ATTACHMENTS) {
      throw new DesignError('invalid_input', 'A review message may have up to six attachments');
    }
    const images = new Map<string, ReviewImage>();
    for (const id of new Set(ids)) images.set(id, (await this.read(project, id)).image);
    for (const input of inline) {
      const image = await this.put(project, input);
      images.set(image.id, image);
    }
    return [...images.values()];
  }

  async readResource(resourceId: string): Promise<ReviewResource> {
    const match = resourcePattern.exec(resourceId);
    if (!match) throw new DesignError('missing_reference', 'Review resource was not found');
    const entry = (await this.workspace.listWorkingCopies()).find(copy => digest(copy.workingCopyId) === match[1]);
    if (!entry) throw new DesignError('missing_reference', 'Review resource was not found');
    const project = await reviewProject(this.workspace, entry.workingCopyId);
    const { image, bytes } = await this.read(project, 'att_' + match[2]);
    return { bytes, mimeType: image.mimeType, name: image.fileName };
  }

  private async read(project: ReviewProject, id: string) {
    if (!reviewImageIdSchema.safeParse(id).success) throw new DesignError('invalid_input', 'Invalid review image ID');
    const store = this.store.forProject(project);
    const parsed = reviewImageSchema.safeParse(await store.optional(project.workingCopyId, 'attachments', `${id}.json`));
    if (!parsed.success || parsed.data.id !== id || parsed.data.attachmentId !== id || parsed.data.sha256 !== id.slice(4)) {
      throw new DesignError('missing_reference', 'Review attachment was not found');
    }
    const image = { ...parsed.data, ...resourceLinks(project, parsed.data.sha256) };
    const bytes = Buffer.from(await store.readBytes(project.workingCopyId, 'attachments', `${image.sha256}.${reviewImageExtension[image.mimeType]}`));
    if (bytes.length !== image.byteLength || digest(bytes) !== image.sha256 || reviewImageMime(bytes) !== image.mimeType) {
      throw new DesignError('source_conflict', 'Review attachment integrity check failed');
    }
    return { image, bytes };
  }
}
