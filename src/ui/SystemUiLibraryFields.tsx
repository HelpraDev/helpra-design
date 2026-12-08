import { Checkbox, Input } from "@helpra/ui/primitives";
import { useEffect, useId, useState } from "react";
import { uiLibrarySelectionSchema, type GitSource, type UiLibrarySelection } from "../contracts/external-integrations.js";
import {
  defaultUiLibrarySubdir, defaultUiPackageName, inspectSystemSourceResponseSchema, systemsPath, uiLibraryInspectionSchema, uiLibrarySubdirSchema,
} from "../contracts/system-ui-library.js";
import type { DesignClient } from "./api.js";
import { CreationField } from "./CreationField.js";
import { CustomCombobox } from "./CustomSelect.js";
import { GitCreationFields } from "./GitCreationFields.js";
import { MotionSegmentedControl } from "./MotionSelection.js";
import { Badge, Button, Icon } from "./primitives.js";
import { type GitCreationSource, useGitCreationSource } from "./useGitCreationSource.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

type Mode = Exclude<UiLibrarySelection["mode"], "none">;

function useSourceInspection<T>(client: DesignClient, payload: object | undefined, schema: import("zod").ZodType<T>) {
  const key = payload && JSON.stringify(payload);
  const [checked, setChecked] = useState<{ key: string; result?: T; failed?: boolean }>();
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void client.requestJson(systemsPath + "/inspect-source", {
        method: "POST", body: JSON.parse(key), signal: controller.signal,
      }, schema).then(result => {
        if (!controller.signal.aborted) setChecked({ key, result });
      }, () => {
        if (!controller.signal.aborted) setChecked({ key, failed: true });
      });
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [client, key, schema]);
  return { result: checked?.key === key ? checked?.result : undefined,
    loading: Boolean(key && key !== checked?.key), failed: Boolean(key && key === checked?.key && checked?.failed) };
}

export function useSystemUiLibrary(client: DesignClient, system?: GitCreationSource, fromGit = false,
  existing?: { mode: string; sourceId?: string; packageName?: string; required?: boolean; systemSource?: GitSource; binding?: GitSource; localPath?: string }) {
  const local = client.identity?.mode === "local";
  const [open, setOpen] = useState<boolean>();
  const [selected, setSelected] = useState<Mode>();
  const [sameRepo, setSameRepo] = useState(existing?.mode === "in_same_repo" ? existing.binding?.subdir ?? "" : "");
  const [localPath, setLocalPath] = useState(existing?.mode === "local" ? existing.localPath ?? "" : "");
  const [consent, setConsent] = useState<string>();
  const source = system?.source ?? existing?.systemSource;
  const inspection = useSourceInspection(client, fromGit && source ? { source } : undefined, inspectSystemSourceResponseSchema);
  const requirement = inspection.result?.uiLibraryRequirement;
  const required = Boolean(existing?.required || requirement?.required && !requirement.alreadyResolved);
  const defaultOpen = fromGit && (inspection.result?.isEmpty || requirement?.sourceId ||
    inspection.result?.destination?.packageState === "valid");
  const resolved = !existing && Boolean(requirement?.alreadyResolved && requirement.sourceId && requirement.suggestedMode !== "in_same_repo");
  const active = required || (open ?? (existing ? existing.mode !== "none" : Boolean(defaultOpen) && !resolved));
  const currentMode = existing?.mode === "in_same_repo" || existing?.mode === "git_ui_package" || existing?.mode === "local" ? existing.mode : undefined;
  const mode = selected === "in_same_repo" && !fromGit || selected === "local" && !local
    ? fromGit ? "in_same_repo" : local ? "local" : "git_ui_package"
    : selected ?? currentMode ?? (fromGit ? requirement?.suggestedMode ?? "in_same_repo" : local ? "local" : "git_ui_package");
  const git = useGitCreationSource(client, "system", active && mode === "git_ui_package", existing?.mode === "git_ui_package" ? existing.binding : undefined);
  const suggestion = requirement?.inSameRepoSubdir ?? defaultUiLibrarySubdir;
  const folder = sameRepo || suggestion;
  const systemSubdir = source?.subdir;
  const overlap = Boolean(systemSubdir && (folder === systemSubdir || folder.startsWith(systemSubdir + "/") || systemSubdir.startsWith(folder + "/")));
  const sameRepoInvalid = overlap || !uiLibrarySubdirSchema.safeParse(folder).success;
  const exact = useSourceInspection(client, active && mode === "in_same_repo" && source && sameRepo && !sameRepoInvalid
    ? { source, uiSubdir: folder } : undefined, inspectSystemSourceResponseSchema);
  const packageName = requirement?.packageName ?? existing?.packageName;
  const separate = useSourceInspection(client, active && mode === "git_ui_package" && git.source && uiLibrarySubdirSchema.safeParse(git.subdir).success
    ? { source: git.source, packageOnly: true, packageName } : undefined, uiLibraryInspectionSchema);
  const destination = mode === "git_ui_package" ? separate.result : (sameRepo ? exact.result : inspection.result)?.destination;
  const consentKey = JSON.stringify([mode, mode === "git_ui_package" ? git.source : source, folder, destination?.remoteOid]);
  const initialize = consent === consentKey;
  const setInitialize = (checked: boolean) => setConsent(checked ? consentKey : undefined);
  const eligible = destination?.packageState === "valid" || destination?.packageState === "missing" && initialize;
  const automatic = resolved && !active;
  const payload = !active ? automatic ? undefined : { mode: "none" as const }
    : mode === "in_same_repo" && !sameRepoInvalid && eligible ? { mode, subdir: folder, initializeIfEmpty: initialize }
    : mode === "git_ui_package" && git.source && eligible ? { ...git.source, mode, initializeIfEmpty: initialize,
      expectedRemoteOid: destination?.remoteOid }
    : mode === "local" ? { mode, localPath } : undefined;
  const parsed = uiLibrarySelectionSchema.safeParse(payload);
  return {
    active, setOpen, mode, valid: automatic || parsed.success,
    edited: open !== undefined || selected !== undefined || sameRepo !== (existing?.mode === "in_same_repo" ? existing.binding?.subdir ?? "" : "") ||
      localPath !== (existing?.mode === "local" ? existing.localPath ?? "" : "") ||
      Boolean(git.source && JSON.stringify(git.source) !== JSON.stringify(existing?.binding)) || initialize,
    setSelected, sameRepo, setSameRepo, localPath, setLocalPath, initialize, setInitialize,
    required, requirement, packageName, local, git, suggestion, sameRepoInvalid, fromGit,
    loading: inspection.loading || exact.loading || separate.loading,
    preflightFailed: inspection.failed || exact.failed || separate.failed,
    showInitialize: destination?.packageState === "missing",
    invalidPackage: destination?.packageState === "invalid", payload: parsed.success ? parsed.data : undefined,
  };
}

export function SystemUiLibraryFields({ client, library, busy }: {
  client: DesignClient; library: ReturnType<typeof useSystemUiLibrary>; busy: boolean;
}) {
  const { t } = useWorkbenchLanguage();
  const fieldId = useId();
  const panelId = useId();
  const { active, mode, required, requirement } = library;
  const modeOptions = [
    ...(library.fromGit ? [{ value: "in_same_repo" as const, label: t("uiLibrarySameRepo") }] : []),
    { value: "git_ui_package" as const, label: t("uiLibrarySeparateGit") },
    ...(library.local ? [{ value: "local" as const, label: t("localSource") }] : []),
  ];
  const packageName = library.packageName ?? defaultUiPackageName;
  return <section className="git-ui-library" aria-label={t("uiLibrary")}>
    <CreationField icon="component" label={t("uiLibrary")}>
      {required ? <span className="git-ui-required"><Badge>{t("uiLibraryRequired")}</Badge></span>
        : <Button className="git-ui-toggle" type="button" variant="ghost" disabled={busy}
            aria-label={t("uiLibrary") + " · " + (active ? packageName : t("connect"))}
            aria-expanded={active} aria-controls={panelId} onClick={() => library.setOpen(!active)}>
            <Icon name="chevronDown" /><span>{active ? packageName : t("connect")}</span>
          </Button>}
      {required && <small>{t("uiLibraryRequiredHint").replace("%1", packageName)}</small>}
    </CreationField>
    {active && <div className="git-ui-library-fields" id={panelId}>
      <CreationField icon="link" label={t("uiLibraryLocation")}>
        <MotionSegmentedControl<Mode> className="git-ui-modes" aria-label={t("uiLibraryLocation")}
          value={mode} onChange={library.setSelected} options={modeOptions.map(option => ({ ...option, disabled: busy }))} />
      </CreationField>
      {mode === "git_ui_package" && <GitCreationFields client={client} git={library.git} kind="system" busy={busy} uiLibrary />}
      {mode === "in_same_repo" && <CreationField icon="folder" label={t("uiLibraryRepoFolder")}>
        <CustomCombobox className="git-folder-field" popupHeight={104} aria-label={t("uiLibraryRepoFolder")}
          onChange={library.setSameRepo} value={library.sameRepo} placeholder={requirement?.inSameRepoSubdir && required ? library.suggestion : "packages/ui"} options={[]} disabled={busy}
          aria-invalid={library.sameRepoInvalid || undefined} maxLength={512}
          description={<small>{t(library.sameRepoInvalid ? "gitInvalidFolder" : required ? "uiLibraryExistingFolder" : "uiLibraryRepoHint")}</small>} />
      </CreationField>}
      {mode !== "local" && (library.showInitialize || library.invalidPackage) && <div className="git-ui-consent">
        {library.showInitialize && <Checkbox className="git-ui-init" label={t("uiLibraryInitialize")} disabled={busy}
          checked={library.initialize} onChange={event => library.setInitialize(event.target.checked)} />}
        {library.invalidPackage && !library.sameRepoInvalid && <small>{t("uiLibraryInvalidPackage")}</small>}
      </div>}
      {mode === "local" && <CreationField icon="folder" label={t("localDeviceFolder")} htmlFor={fieldId}>
        <Input id={fieldId} containerClassName="design-inline-field" maxLength={4096} value={library.localPath}
          placeholder={t("uiLibraryLocalPath")} onChange={event => library.setLocalPath(event.target.value)} disabled={busy} />
        <small>{t("uiLibraryLocalHint")}</small>
      </CreationField>}
    </div>}
  </section>;
}
