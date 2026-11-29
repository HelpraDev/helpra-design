import { createHash, randomUUID } from 'node:crypto';
import { DesignError } from '../contracts/common.js';
import { attachmentInputSchema, type AttachmentInput, type ReviewEvidencePort, type ReviewResource } from '../contracts/review.js';
import { captureRefSchema, type CaptureRef, type RenderRecord } from '../contracts/render.js';
import { reviewProject, type ReviewProject } from './project.js';
import type { WorkspaceService } from '../contracts/project.js';
import { ReviewStore, validateId } from './storage.js';

interface AttachmentOwner { workingCopyId: string; attachmentId: string }
export class Attachments {
  private readonly handles = new Map<string, AttachmentOwner>();
  constructor(private readonly workspace: WorkspaceService, private readonly store: ReviewStore, private readonly evidence: ReviewEvidencePort, private readonly readSnapshot: WorkspaceService['getSnapshot']) {}

  /** Local resource ownership is hydrated on reads; persisted IDs stay portable. */
  hydrate(workingCopyId: string, capture: CaptureRef): CaptureRef {
    const id = resourceHandle(workingCopyId, capture.id);
    this.handles.delete(id);
    this.handles.set(id, { workingCopyId, attachmentId: capture.id });
    if (this.handles.size > 1024) {
      const oldest = this.handles.keys().next().value;
      if (oldest !== undefined) this.handles.delete(oldest);
    }
    return { ...capture, resource: { id, url: `/api/resources/${id}` } };
  }

  portable(capture: CaptureRef): CaptureRef {
    return { ...capture, resource: { id: capture.id, url: `/api/resources/${capture.id}` } };
  }

  async put(raw: AttachmentInput, validatedProject?: ReviewProject, observation?: { render: RenderRecord; audit(): Promise<void> }): Promise<CaptureRef> {
    const parsed = attachmentInputSchema.safeParse(raw);
    if (!parsed.success) throw new DesignError('invalid_input', 'Invalid attachment input');
    const { workingCopyId, captureId } = parsed.data;
    const project = validatedProject ?? await reviewProject(this.workspace, workingCopyId);
    if (project.workingCopyId !== workingCopyId) throw new DesignError('invalid_input', 'Review context belongs to another working copy');
    if (captureId.startsWith('attachment_')) return this.get(workingCopyId, captureId, project);
    return this.persist(project, await this.prepare(project, captureId, observation));
  }

  async prepare(project: ReviewProject, captureId: string, observation?: { render: RenderRecord; audit(): Promise<void> }) {
    const { workingCopyId } = project;
    const capture = captureRefSchema.parse(await this.evidence.getCapture(captureId));
    const render = observation?.render ?? await this.evidence.getRender(capture.renderId);
    if (observation && (capture.renderId !== render.renderId || capture.theme !== render.theme || capture.scenario !== render.scenario)) throw new DesignError('invalid_input', 'Original image belongs to another observed render');
    if (render.workingCopyId !== workingCopyId || render.projectId !== project.projectId || render.contentRevision !== capture.contentRevision || render.artboardId !== capture.artboardId) throw new DesignError('invalid_input', 'Capture belongs to another project or render');
    const resource = await this.evidence.readResource(capture.resource.id);
    if (resource.mimeType !== 'image/png' || !isPng(resource.bytes) || digest(resource.bytes) !== capture.sha256) throw new DesignError('invalid_input', 'Capture bytes do not match their trusted receipt');
    // Audit after reading evidence, before either attachment write. The comment
    // uses this same audit of the observed revision when its capture matches.
    if (observation) await observation.audit();
    else await this.readSnapshot(workingCopyId, capture.contentRevision);
    return { capture, bytes: resource.bytes };
  }

  async persist(project: ReviewProject, prepared: { capture: CaptureRef; bytes: Uint8Array }): Promise<CaptureRef> {
    const { workingCopyId } = project;
    const { capture, bytes } = prepared;
    const current = await reviewProject(this.workspace, workingCopyId);
    if (current.workingCopyId !== workingCopyId || current.projectId !== project.projectId || current.rootPath !== project.rootPath) throw new DesignError('source_conflict', 'Working copy changed while preparing the attachment');
    const store = this.store.forProject(current);
    const id = `attachment_${randomUUID()}`;
    const attachment = this.portable({ ...capture, id });
    await store.write(workingCopyId, 'attachments', `${id}.png`, bytes);
    await store.write(workingCopyId, 'attachments', `${id}.json`, JSON.stringify(attachment));
    return this.hydrate(workingCopyId, attachment);
  }

  async get(workingCopyId: string, id: string, validatedProject?: ReviewProject): Promise<CaptureRef> {
    validateId(id);
    const project = validatedProject ?? await reviewProject(this.workspace, workingCopyId);
    if (project.workingCopyId !== workingCopyId) throw new DesignError('invalid_input', 'Review context belongs to another working copy');
    const store = this.store.forProject(project);
    const raw = await store.optional(workingCopyId, 'attachments', `${id}.json`);
    const parsed = captureRefSchema.safeParse(raw);
    if (!parsed.success || parsed.data.id !== id || parsed.data.resource.id !== id) throw new DesignError('original_capture_unavailable', 'Saved original capture is unavailable');
    let bytes: Uint8Array;
    try { bytes = await store.readBytes(workingCopyId, 'attachments', `${id}.png`); }
    catch (error) { if (error instanceof DesignError && error.code === 'missing_reference') throw new DesignError('original_capture_unavailable', 'Saved original image bytes are unavailable'); throw error; }
    if (digest(bytes) !== parsed.data.sha256) throw new DesignError('original_capture_unavailable', 'Saved original capture integrity check failed');
    return this.hydrate(workingCopyId, parsed.data);
  }

  async readResource(id: string): Promise<ReviewResource> {
    validateId(id);
    if (!id.startsWith('attachment_')) throw new DesignError('missing_reference', 'Review resource was not found');
    const scoped = /^attachment_resource_[a-f0-9]{64}_[a-f0-9]{64}$/.test(id);
    const owner = (scoped ? this.handles.get(id) : undefined) ?? await this.findOwner(id);
    if (!owner) throw new DesignError('missing_reference', 'Review resource was not found');
    const project = await reviewProject(this.workspace, owner.workingCopyId);
    await this.get(owner.workingCopyId, owner.attachmentId, project);
    return { bytes: await this.store.forProject(project).readBytes(owner.workingCopyId, 'attachments', `${owner.attachmentId}.png`), mimeType: 'image/png', name: `${owner.attachmentId}.png` };
  }

  private async findOwner(id: string): Promise<AttachmentOwner | undefined> {
    const scoped = /^attachment_resource_[a-f0-9]{64}_[a-f0-9]{64}$/.test(id);
    const matches: AttachmentOwner[] = [];
    for (const entry of await this.workspace.listWorkingCopies()) {
      if (scoped && !id.startsWith(resourceOwnerPrefix(entry.workingCopyId))) continue;
      // A legacy uniqueness decision requires every registered root to be available, even when its file is absent.
      if (!scoped) await reviewProject(this.workspace, entry.workingCopyId);
      const names = scoped ? await this.store.names(entry.workingCopyId, 'attachments') : [`${id}.json`];
      for (const filename of names) {
        const attachmentId = filename.slice(0, -5);
        if (scoped && resourceHandle(entry.workingCopyId, attachmentId) !== id) continue;
        if (await this.store.optional(entry.workingCopyId, 'attachments', filename) === undefined) continue;
        matches.push({ workingCopyId: entry.workingCopyId, attachmentId });
      }
    }
    if (matches.length > 1) throw new DesignError('invalid_input', 'This portable attachment exists in multiple working copies; reload its scoped resource reference');
    const owner = matches[0];
    if (owner && scoped) this.handles.set(id, owner);
    return owner;
  }
}

function resourceOwnerPrefix(workingCopyId: string): string { return `attachment_resource_${createHash('sha256').update(workingCopyId).digest('hex')}_`; }
function resourceHandle(workingCopyId: string, attachmentId: string): string { return `${resourceOwnerPrefix(workingCopyId)}${createHash('sha256').update(attachmentId).digest('hex')}`; }
function digest(bytes: Uint8Array): string { return `sha256:${createHash('sha256').update(bytes).digest('hex')}`; }
function isPng(bytes: Uint8Array): boolean { return Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])); }
