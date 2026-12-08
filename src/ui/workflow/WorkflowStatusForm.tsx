import { Input } from "@helpra/ui/primitives";
import { useState, type FormEvent } from "react";
import { artboardApprovalStatusSchema, type ArtboardApprovalStatus } from "../../contracts/artboard-approval.js";
import { workflowColorSchema, workflowColorTokens, workflowDefaults, workflowNameSchema, type WorkflowStatus } from "../../contracts/workflow.js";
import { CustomSelect } from "../CustomSelect.js";
import { AccountField } from "../external/AccountControls.js";
import { Button } from "../primitives.js";
import { useWorkflowText } from "./workflowCopy.js";
import { workflowColorStyle, workflowStatusName } from "./workflowPresentation.js";

export type StatusFields = Pick<WorkflowStatus, "name" | "category" | "color">;

export function WorkflowStatusForm({ categories, original, startingCategory, canMove, count, busy, error, onSave, onBack }: {
  categories: ArtboardApprovalStatus[];
  original?: WorkflowStatus;
  startingCategory: ArtboardApprovalStatus;
  canMove: boolean;
  count: number;
  busy: boolean;
  error: string;
  onSave: (fields: StatusFields) => void;
  onBack: () => void;
}) {
  const text = useWorkflowText();
  const [name, setName] = useState(() => original ? workflowStatusName(original, text) : "");
  const [category, setCategory] = useState(startingCategory);
  const [color, setColor] = useState(original?.color ?? workflowDefaults[startingCategory].color);
  const [custom, setCustom] = useState(color.startsWith("#"));
  const [validation, setValidation] = useState<"invalidName" | "invalidColor">();
  const moving = original && category !== original.category && count > 0;
  const options = workflowColorTokens.map(value => ({ value: String(value), label: text(value) }));

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const validName = workflowNameSchema.safeParse(original && name === workflowStatusName(original, text) ? original.name : name);
    const validColor = workflowColorSchema.safeParse(color.trim());
    if (!validName.success) return setValidation("invalidName");
    if (!validColor.success) return setValidation("invalidColor");
    setValidation(undefined);
    onSave({ name: validName.data, category, color: validColor.data });
  }

  return <form onSubmit={save} className="workflow-status-form">
    <AccountField label={text("name")}><Input containerClassName="design-inline-field" value={name} maxLength={80} required autoFocus disabled={busy}
      onChange={event => { setName(event.currentTarget.value); setValidation(undefined); }} /></AccountField>
    <div className="workflow-form-options">
      <div className="account-field"><span>{text("category")}</span>
        <CustomSelect aria-label={text("category")} value={category} disabled={busy || original?.isDefault || Boolean(original && !canMove)}
          options={categories.map(value => ({ value, label: text(value) }))}
          onChange={value => { const next = artboardApprovalStatusSchema.safeParse(value); if (next.success) setCategory(next.data); }} />
      </div>
      <div className="account-field"><span>{text("color")}</span>
        <div className="workflow-color-select">
          <span className="workflow-color-swatch" style={workflowColorStyle(workflowColorSchema.safeParse(color).data ?? "muted")} aria-hidden="true" />
          <CustomSelect aria-label={text("color")} value={custom ? "custom" : color} disabled={busy}
            options={[...options, { value: "custom", label: text("customColor") }]}
            onChange={value => { setCustom(value === "custom"); setColor(value === "custom" ? "#" : value); setValidation(undefined); }} />
        </div>
      </div>
    </div>
    {custom && <AccountField label={text("hexColor")}>
      <Input containerClassName="design-inline-field" value={color} placeholder="#RRGGBB" maxLength={7} required disabled={busy}
        onChange={event => { setColor(event.currentTarget.value); setValidation(undefined); }} />
    </AccountField>}
    {moving && <p className="workflow-muted">{text("moveConfirm", count)}</p>}
    {(validation || error) && <p className="workflow-error" role="alert">{validation ? text(validation) : error}</p>}
    <footer>
      <Button onClick={onBack} disabled={busy}>{text("cancel")}</Button>
      <Button variant="primary" type="submit" disabled={busy}>{text("save")}</Button>
    </footer>
  </form>;
}
