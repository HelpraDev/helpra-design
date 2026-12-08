import { Button as UiButton } from "@helpra/ui/primitives";
import type { WorkflowStatus } from "../../contracts/workflow.js";
import { ApprovalStatusGlyph } from "../approvals/ApprovalStatusGlyph.js";
import { Icon } from "../primitives.js";
import { useWorkflowText } from "./workflowCopy.js";
import { canAssignCategory, workflowStatusName, type ApprovalChoice } from "./workflowPresentation.js";

export function StatusPicker({ statuses, current, canEditCanvas, onChoose }: {
  statuses: readonly WorkflowStatus[];
  current: string | null;
  canEditCanvas: boolean;
  onChoose: (choice: ApprovalChoice) => void;
}) {
  const text = useWorkflowText();
  const allowed = statuses.filter(item => canAssignCategory(item.category, canEditCanvas));
  const categories = [...new Set(allowed.map(status => status.category))];
  return <div className="inline-approval-options workflow-status-picker">
    {categories.map(category => <div key={category} role="group" aria-label={text(category)}>
      <p>{text(category)}</p>
      {allowed.filter(status => status.category === category).map(status => <UiButton variant="ghost" size="sm"
        key={status.statusId} type="button" aria-current={current === status.statusId || undefined}
        onClick={() => onChoose(status)}>
        <ApprovalStatusGlyph status={category} color={status.color} size={14} />
        <span>{workflowStatusName(status, text)}</span>
        {current === status.statusId && <span className="inline-approval-current"><Icon name="check" size={13} /></span>}
      </UiButton>)}
    </div>)}
  </div>;
}
