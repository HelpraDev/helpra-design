import { Textarea } from "@helpra/ui/primitives";
import { useId } from "react";
import { CreationField } from "./CreationField.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

export function CreationDescription({ value, onChange, disabled }: {
  value: string; onChange(value: string): void; disabled: boolean;
}) {
  const id = useId();
  const { t } = useWorkbenchLanguage();
  return <CreationField icon="file" label={t("creationDescription")} htmlFor={id}>
    <Textarea id={id} rows={2} maxLength={1000} value={value} readOnly={disabled} onChange={event => onChange(event.target.value)} />
  </CreationField>;
}
