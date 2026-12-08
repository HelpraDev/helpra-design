import type { ReactNode } from "react";
import type { z } from "zod";
import type { issuedPatSchema } from "../../contracts/external-credentials.js";
import type { DesignClient } from "../api.js";
import { AccountHeading, AccountShell } from "./AccountShell.js";
import { AccessTokens } from "./AccessTokens.js";
import { GitProfiles } from "./GitProfiles.js";
import { People } from "./People.js";
import { Profile } from "./Profile.js";
import { ProjectAccess } from "./ProjectAccess.js";
import { RoleEditor } from "./RoleEditor.js";
import { SmtpSettings } from "./SmtpSettings.js";
import type { rotatedSessionSchema } from "./account-api.js";
import { useAccountText } from "./account-copy.js";
import { SettingsStartup } from "./SettingsStartup.js";

type SettingsProps = {
  admin: boolean;
  page: string;
  query: string;
  client: DesignClient;
  userId: string;
  csrf: string;
  busy?: boolean;
  passwordChanged?: boolean;
  sampleToken?: z.infer<typeof issuedPatSchema>;
  onPasswordChanged?(session: z.infer<typeof rotatedSessionSchema>): void;
  onSessionEnded?(): void;
  onSignOut?(): void;
};

const noSessionChange = () => undefined;

export function AccountSettings({ admin, page, query, client, userId, csrf, busy, passwordChanged, sampleToken,
  onPasswordChanged = noSessionChange, onSessionEnded = noSessionChange, onSignOut }: SettingsProps) {
  const text = useAccountText();
  let content: ReactNode;
  if (page === "profile") content = <Profile csrf={csrf} onSession={onPasswordChanged} passwordChanged={passwordChanged} />;
  else if (page === "tokens") content = <AccessTokens csrf={csrf} sample={sampleToken} />;
  else if (admin && page === "integrations") content = <><GitProfiles csrf={csrf} /><SmtpSettings csrf={csrf} /></>;
  else if (admin && page === "people") content = <People client={client} csrf={csrf} selfId={userId} onSessionEnded={onSessionEnded} />;
  else if (admin && page === "projects") content = <ProjectAccess key={query} csrf={csrf} client={client} />;
  else if (admin && page === "roles") content = <RoleEditor csrf={csrf} />;
  else content = <><AccountHeading title={text("settings")} /><p className="account-muted">{text("unavailable")}</p></>;
  return <AccountShell admin={admin} page={page} viewKey={page + query} busy={busy} onSignOut={onSignOut}>
    <SettingsStartup>{content}</SettingsStartup>
  </AccountShell>;
}
