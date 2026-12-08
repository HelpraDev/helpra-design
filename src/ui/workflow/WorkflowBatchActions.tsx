import { useState } from "react";
import type { WorkflowStatus } from "../../contracts/workflow.js";
import { CustomSelect } from "../CustomSelect.js";
import { Button } from "../primitives.js";
import { useWorkflowText } from "./workflowCopy.js";
import { canAssignCategory, statusOptions, type ApprovalChoice } from "./workflowPresentation.js";

export function WorkflowBatchActions({ statuses, ids, canEditCanvas, busy, onApply, onClose }: {
  statuses: readonly WorkflowStatus[]; ids: string[]; canEditCanvas: boolean; busy: boolean;
  onApply: (ids: string[], status: ApprovalChoice) => Promise<boolean>; onClose: () => void;
}) {
  const text = useWorkflowText();
  const [chosen, setChosen] = useState("");
  const allowed = statuses.filter(status => canAssignCategory(status.category, canEditCanvas));
  const status = allowed.find(item => item.statusId === chosen);
  return <footer className="workflow-batch-footer">
    <span aria-live="polite">{text("selectedArtboards", ids.length)}</span>
    <CustomSelect aria-label={text("pickStatus")} placeholder={text("pickStatus")} value={status?.statusId ?? ""}
      options={statusOptions(allowed, text)} onChange={setChosen} disabled={busy} />
    <div>
      <Button variant="ghost" onClick={onClose} disabled={busy}>{text("cancel")}</Button>
      <Button variant="primary" disabled={!ids.length || !status || busy} onClick={() => {
        if (status) void onApply(ids, status).then(saved => { if (saved) onClose(); });
      }}>{text("apply")}</Button>
    </div>
  </footer>;
}
