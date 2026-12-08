import { useId, type FormEvent, type ReactNode } from "react";
import { AccountSkeleton, Avatar } from "../AccountSkeleton.js";
import { CustomSelect, type SelectOption } from "../CustomSelect.js";
import { IconButton, Button, Dialog, DialogDismissButton, Icon, type IconName } from "../primitives.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { projectPageSize, type ExternalRole } from "../../contracts/external-account.js";
import { accountError, roleName, useAccountText } from "./account-copy.js";
import { useAccountAction } from "./account-resource.js";

import "./account-dialog.css";

export { AccountSkeleton, Avatar };

export function AccountError({ failure }: { failure?: { error: unknown } }) {
  const text = useAccountText();
  return failure ? <p role="alert" className="account-error">{accountError(failure.error, text)}</p> : null;
}

export function AccountLoader({ failure }: { failure?: { error: unknown } }) {
  return failure ? <AccountError failure={failure} /> : <AccountSkeleton />;
}

export function AccountIconButton({ label, icon, danger, expanded, disabled, descriptionId, controlsId, onClick }: {
  label: string; icon: IconName; danger?: boolean; expanded?: boolean; disabled?: boolean; descriptionId?: string; controlsId?: string; onClick: () => void;
}) {
  return <IconButton size="sm" icon={<Icon name={icon} />} aria-label={label} data-tooltip={label} aria-expanded={expanded} aria-controls={controlsId}
    aria-describedby={descriptionId} disabled={disabled}
    className={`account-icon button ghost ${danger ? "account-danger" : ""}`} onClick={onClick} />;
}

export function AccountField({ label, children, note, noteId }: { label: string; children: ReactNode; note?: string; noteId?: string }) {
  return <label className="account-field"><span>{label}</span>{children}{note && <small id={noteId}>{note}</small>}</label>;
}

export function RoleSelect({ label, roles, value, onChange, extra = [], flat = true, disabled }: {
  label: string; roles: ExternalRole[]; value: string; onChange: (value: string) => void; extra?: SelectOption[];
  flat?: boolean; disabled?: boolean;
}) {
  const { language } = useWorkbenchLanguage();
  return <CustomSelect aria-label={label} className={flat ? "account-role-select" : ""} value={value} onChange={onChange}
    disabled={disabled} options={[...roles.map(role => ({ value: role.roleId, label: roleName(role, language) })), ...extra]} />;
}

export function AccountSelectField({ label, value, options, onChange }: {
  label: string; value: string; options: SelectOption[]; onChange: (value: string) => void;
}) {
  const id = useId();
  return <div className="account-field"><label htmlFor={id}>{label}</label>
    <CustomSelect id={id} aria-label={label} value={value} options={options} onChange={onChange} /></div>;
}

export function AccountPager({ offset, nextOffset, onPage }: { offset: number; nextOffset: number | null; onPage: (offset: number) => void }) {
  const text = useAccountText();
  if (!offset && nextOffset === null) return null;
  return <div className="account-pager">
    <Button variant="ghost" disabled={!offset} onClick={() => onPage(Math.max(0, offset - projectPageSize))}>{text("previous")}</Button>
    <Button variant="ghost" disabled={nextOffset === null} onClick={() => { if (nextOffset !== null) onPage(nextOffset); }}>{text("next")}</Button>
  </div>;
}

export function AccountDialog({ title, actionLabel, onClose, onSubmit, disabled, danger, className, children }: {
  title: string; actionLabel: string; onClose: () => void; onSubmit: (fields: FormData) => Promise<void>; disabled?: boolean;
  danger?: boolean; className?: string; children: ReactNode;
}) {
  const text = useAccountText();
  const action = useAccountAction();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void action.run(() => onSubmit(fields));
  }
  return <Dialog title={title} className={className ? `account-modal ${className}` : "account-modal"} onClose={onClose} closeDisabled={action.busy}>
    <form className="dialog-body account-dialog" onSubmit={submit}>
      {children}
      <AccountError failure={action.failure} />
      <footer>
        <DialogDismissButton data-dialog-autofocus={danger ? "" : undefined} disabled={action.busy}>{text("cancel")}</DialogDismissButton>
        <Button type="submit" variant={danger ? "danger" : "primary"} disabled={disabled || action.busy}>{actionLabel}</Button>
      </footer>
    </form>
  </Dialog>;
}
