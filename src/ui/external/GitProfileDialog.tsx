import { Input } from "@helpra/ui/primitives";
import { useId, useState } from "react";
import { gitProfileInputSchema, type GitProfile, type GitProfileInput, type GitProvider } from "../../contracts/external-integrations.js";
import { MotionSegmentedControl } from "../MotionSelection.js";
import { publicSandbox } from "../publicSandbox.js";
import { AccountDialog, AccountField } from "./AccountControls.js";
import { useAccountText } from "./account-copy.js";
import { ExternalAuthError } from "./api.js";
import "./git-profile-dialog.css";

export const gitProviderNames = { github: "GitHub", gitlab: "GitLab" } as const;
const cloud = { github: "https://github.com", gitlab: "https://gitlab.com" } as const;

export function ProfileDialog({ existing, onClose, onSubmit }: {
  existing?: GitProfile; onClose: () => void; onSubmit(input: GitProfileInput): Promise<void>;
}) {
  const text = useAccountText();
  const tokenNote = useId();
  const [provider, setProvider] = useState<GitProvider>(existing?.provider ?? "gitlab");
  const [baseOrigin, setBaseOrigin] = useState(existing?.baseOrigin ?? "");
  const hasStoredSecret = existing?.hasSecret && existing.provider === provider && existing.baseOrigin === (baseOrigin || cloud[provider]);

  async function save(fields: FormData) {
    const secret = String(fields.get("secret") ?? "");
    const input = gitProfileInputSchema.safeParse({ label: fields.get("label"), provider,
      baseOrigin: baseOrigin || (publicSandbox ? "https://git.example.com" : cloud[provider]), secret: secret || undefined });
    if (!input.success) throw new ExternalAuthError("invalid_input");
    await onSubmit(input.data);
  }

  return <AccountDialog className="account-integration-dialog git-profile-dialog" title={text(existing ? "editGitProfile" : "createGitProfile")}
    actionLabel={text("verifyAndSave")} onClose={onClose} onSubmit={save}>
    <p className="account-muted">{text(publicSandbox ? "gitDemoProfileDescription" : "gitProfileDescription")}</p>
    <div className="git-profile-fields">
      <AccountField label={text("gitLabel")}><Input containerClassName="design-inline-field" name="label" required maxLength={128} autoComplete="off"
        defaultValue={existing?.label} placeholder={text("gitExampleLabel")} data-dialog-autofocus="" /></AccountField>
      <div className="account-field">
        <span>{text("gitProvider")}</span>
        <MotionSegmentedControl className="git-profile-provider" aria-label={text("gitProvider")} value={provider}
          options={(["github", "gitlab"] as const).map(value => ({
            value, label: gitProviderNames[value], disabled: Boolean(existing?.bindingCount) && value !== provider,
          }))}
          onChange={value => { if (value !== provider) { setProvider(value); setBaseOrigin(""); } }} />
      </div>
      <AccountField label={`URL ${gitProviderNames[provider]}`} note={publicSandbox ? undefined : text(provider === "gitlab" ? "gitlabOriginHelp" : "githubOriginHelp")}>
        <Input containerClassName="design-inline-field" type="url" value={baseOrigin} maxLength={512} disabled={Boolean(existing?.bindingCount)}
          placeholder={publicSandbox ? "https://git.example.com" : provider === "gitlab" ? "https://git.alpha.ru" : cloud.github}
          onChange={event => setBaseOrigin(event.target.value)} />
      </AccountField>
      {!publicSandbox && <AccountField label={text("gitToken")} note={text("gitTokenHelp")} noteId={tokenNote}>
        <Input containerClassName="design-inline-field" name="secret" type="password" required={!hasStoredSecret} maxLength={1024} autoComplete="new-password"
          aria-label={text("gitToken")} aria-describedby={tokenNote} placeholder={text(hasStoredSecret ? "gitStoredToken" : "gitTokenHint")} data-private="" />
      </AccountField>}
    </div>
  </AccountDialog>;
}
