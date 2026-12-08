import { Input } from "@helpra/ui/primitives";
import { CreationField } from "./CreationField.js";
import { useEffect, useId, useRef, useState } from "react";
import { directoryPickerPath, directoryPickerResultSchema } from "../contracts/local-directory-picker.js";
import { errorMessage, type DesignClient } from "./api.js";
import { Button } from "./primitives.js";
import { publicSandbox } from "./publicSandbox.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

type FolderPickerClient = Pick<DesignClient, "identity" | "requestJson">;

export async function chooseFolder(client: FolderPickerClient, workingCopyId: string | undefined, signal: AbortSignal, onChange: (path: string) => void) {
  const result = await client.requestJson(directoryPickerPath, {
    method: "POST", body: workingCopyId ? { workingCopyId } : {}, signal,
  }, directoryPickerResultSchema);
  if (!signal.aborted && !result.canceled) onChange(result.path);
}

export function FolderPathField({ client, label, placeholder, value, onChange, onError, workingCopyId, autoFocus, required, disabled, creationLayout, hint }: {
  client: FolderPickerClient;
  label: string;
  placeholder: string;
  value: string;
  onChange(value: string): void;
  onError(error: string): void;
  workingCopyId?: string;
  autoFocus?: boolean;
  required?: boolean;
  disabled?: boolean;
  creationLayout?: boolean;
  hint?: string;
}) {
  const { t } = useWorkbenchLanguage();
  const inputId = useId();
  const [picking, setPicking] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  async function pick() {
    if (active.current) return;
    const request = new AbortController();
    active.current = request;
    setPicking(true);
    onError("");
    try { await chooseFolder(client, workingCopyId, request.signal, onChange); }
    catch (error) { if (!request.signal.aborted) onError(errorMessage(error)); }
    finally {
      active.current = null;
      if (!request.signal.aborted) setPicking(false);
    }
  }

  const controls = <div className="folder-path-row">
    <Input containerClassName="design-inline-field" id={inputId} autoFocus={autoFocus} required={required} value={value}
      disabled={disabled} placeholder={placeholder} onChange={event => onChange(event.target.value)} />
    {!publicSandbox && client.identity?.mode === "local" && client.identity.localDirectoryPicker && (
      <Button icon="folder" variant="ghost" aria-label={t("chooseFolder")} data-tooltip={t("chooseFolder")}
        disabled={disabled || picking} onClick={() => void pick()} />
    )}
  </div>;
  if (creationLayout) return <CreationField icon="folder" label={label} htmlFor={inputId}>
    {controls}{hint && <small>{hint}</small>}
  </CreationField>;
  return <div className="folder-path-field"><label htmlFor={inputId}>{label}</label>{controls}</div>;
}
