import { externalApprovalCommentRequestSchema } from '../../../contracts/approval-comment.js';
import { DesignError, idSchema } from '../../../contracts/common.js';
import type { ApprovalComments } from '../../agent/approval-comment.js';
import { forbidden, projectPermissions } from '../policy.js';
import type { PreviewGrants } from '../preview-grants.js';
import type { ResourceOwners } from '../resource-owner.js';
import type { ExternalSubjects, Subject } from '../subjects.js';
import type { WriteFence } from '../write-fence.js';
import type { ExternalWorkflow } from './service.js';

export const approvalCommentPath = /^\/api\/working-copies\/([^/]+)\/artboards\/([^/]+)\/approval-comment$/;
export class ExternalApprovalComments {
  constructor(private readonly ports: {
    comments: ApprovalComments; workflow: ExternalWorkflow; owners: ResourceOwners;
    subjects: ExternalSubjects; preview: PreviewGrants; writes: WriteFence;
  }) {}

  async materialize(principal: Subject, copy: string | undefined, board: string | undefined, raw: unknown) {
    const workingCopyId = idSchema.safeParse(copy).data;
    const artboardId = idSchema.safeParse(board).data;
    const input = externalApprovalCommentRequestSchema.safeParse(raw).data;
    if (!workingCopyId || !artboardId || !input) throw new DesignError('invalid_input', 'Invalid approval discussion request.');
    const { comments, workflow, owners, subjects, preview, writes } = this.ports;
    return writes.run(async () => {
      const subject = await subjects.refresh(principal, 'http', principal.tabKey);
      if (subject.kind !== 'human') throw forbidden();
      const index = await owners.index(subject);
      const action = 'workflowOperation' in input ? 'design_set_artboard_workflow' : 'design_set_artboard_approval';
      const target = owners.project(subject, index, workingCopyId, action);
      if (!projectPermissions(subject, target).includes('comments.write')) throw forbidden();
      const note = await workflow.approvalNote(input, artboardId, target, subject);
      return preview.run({ action, subject, target }, () => comments.materializeExternal(workingCopyId, artboardId, note.operationId, note));
    });
  }
}
