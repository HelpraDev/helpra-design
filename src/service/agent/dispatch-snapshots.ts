import { z } from 'zod';
import { dispatchIdSchema } from '../../contracts/agent-targets.js';
import type { RendererService } from '../../contracts/render.js';
import type { ReviewService, Thread } from '../../contracts/review.js';
import type { AgentCommentDispatchPayload } from '../../embed/types.js';
import { atomicProjectWrite, isMissing, jsonText, readProjectBytes } from '../../project/paths.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import { commentPayload, dispatchPayloadSchema, MAX_DISPATCH_IMAGE_BYTES } from './payload.js';
import type { DispatchReceipt } from './receipts.js';
import { acquireAgentStateLock } from './target-preferences.js';

// This private snapshot keeps provenance and resource IDs. Inline bytes live in
// the original resources or the transport's expiring image cache.
const snapshotSchema = dispatchPayloadSchema.safeExtend({ targetAgentId: z.string().min(1).max(220) });
export class DispatchSnapshots {
  constructor(private readonly services: {
    workspace: ProjectWorkspace; review: ReviewService; renderer: RendererService; origin: () => string;
  }) {}

  async prepare(receipt: DispatchReceipt, host: AgentCommentDispatchPayload['host'], thread?: Thread) {
    const { workspace, review, renderer, origin } = this.services;
    if (receipt.connector?.key.providerId !== 't3code') {
      const saved = thread ?? await review.getThread(receipt.workingCopyId, receipt.threadId);
      return commentPayload(workspace, review, renderer, origin(), receipt, saved, host);
    }
    const filename = 'agent-delivery-snapshots/' + dispatchIdSchema.parse(receipt.dispatchId) + '.json';
    const readSnapshot = async () => {
      try {
        const raw: unknown = JSON.parse((await readProjectBytes(workspace.stateDir, filename, true)).toString('utf8'));
        return snapshotSchema.parse(raw);
      } catch (error) { if (isMissing(error)) return undefined; throw error; }
    };
    const existing = await readSnapshot();
    if (existing) return this.hydrate(existing);
    const saved = thread ?? await review.getThread(receipt.workingCopyId, receipt.threadId);
    const payload = await commentPayload(workspace, review, renderer, origin(), receipt, saved, host);
    payload.comment.threadVersion = receipt.connector.threadVersion;
    const { screenshotPngBase64: _png, attachments, ...comment } = payload.comment;
    const snapshot = {
      ...payload, comment: { ...comment, attachments: attachments?.map(({ dataBase64: _bytes, ...item }) => item) },
    };
    // A retry can prepare the same dispatch. Publish its immutable snapshot
    // once, without holding this lock while reading the review or its resources.
    const release = await acquireAgentStateLock(workspace.stateDir, filename + '.lock');
    let published: AgentCommentDispatchPayload | undefined;
    try {
      published = await readSnapshot();
      if (!published) await atomicProjectWrite(workspace.stateDir, filename, jsonText(snapshot), true);
    } finally { await release(); }
    return published ? this.hydrate(published) : payload;
  }

  private async hydrate(snapshot: AgentCommentDispatchPayload): Promise<AgentCommentDispatchPayload> {
    let remaining = MAX_DISPATCH_IMAGE_BYTES;
    const resourceId = (uri: string) => /^helpra-design:\/\/resources\/([a-zA-Z0-9_.:-]+)$/.exec(uri)?.[1];
    const useBytes = (bytes: Uint8Array | undefined) => {
      if (!bytes || bytes.length > remaining) return undefined;
      remaining -= bytes.length;
      return Buffer.from(bytes).toString('base64');
    };
    const { screenshotResourceUri, attachments } = snapshot.comment;
    const screenshot = screenshotResourceUri && resourceId(screenshotResourceUri);
    if (screenshot) {
      const image = await this.services.renderer.readResource(screenshot).catch(() => undefined);
      snapshot.comment.screenshotPngBase64 = useBytes(image?.bytes);
    }
    for (const item of attachments ?? []) {
      const id = resourceId(item.resourceUri);
      if (!id) continue;
      const image = await this.services.review.readResource(id).catch(() => undefined);
      item.dataBase64 = useBytes(image?.bytes);
    }
    return snapshot;
  }
}
