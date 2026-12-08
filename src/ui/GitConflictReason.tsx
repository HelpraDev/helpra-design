import { Button } from "@helpra/ui/primitives";
import { useState, type ReactNode } from "react";
import { Dialog } from "./primitives.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

export function GitConflictReason({ className, children }: { className: string; children?: ReactNode }) {
  const { t } = useWorkbenchLanguage();
  const [open, setOpen] = useState(false);
  const label = t("gitAutoConflict");
  const reason = t("gitAutoConflictReason");
  return <>
    <Button type="button" variant="ghost" size="sm" className={className} aria-label={label}
      aria-haspopup="dialog" data-tooltip={open ? undefined : reason} onPointerDown={event => {
        if (event.pointerType === "touch") event.preventDefault();
      }} onClick={event => {
        event.stopPropagation();
        setOpen(true);
      }}>{children ?? label}</Button>
    {open && <Dialog title={label} onClose={() => setOpen(false)} focusHeading>
      <div className="dialog-body">{reason}</div>
    </Dialog>}
  </>;
}
