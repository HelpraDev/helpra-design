import { Checkbox } from '@helpra/ui/primitives';
import { Input } from "@helpra/ui/primitives";
import { useState } from "react";
import { z } from "zod";
import { accountPageSchema, maxDemotionProjects, personProjectSchema, personSchema, projectAccessRowSchema,
  type PersonRoleInput, type ExternalRole, type Person } from "../../contracts/external-account.js";
import { Badge, Button } from "../primitives.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { AccountDialog, AccountError, AccountField, AccountIconButton, AccountLoader, AccountPager, AccountSelectField, Avatar, RoleSelect } from "./AccountControls.js";
import { AccountHeading } from "./AccountShell.js";
import { adminApi, issuedLinkSchema, useAccountRequest, versionHeaders } from "./account-api.js";
import { projectCountText, roleName, useAccountText } from "./account-copy.js";
import { useAccountAction, useAccountResource } from "./account-resource.js";
import { InvitationList, LinkResult } from "./InvitationList.js";
import { useRoles } from "./RoleEditor.js";
import type { DesignClient } from "../api.js";
import { invalidateProjectCatalog } from "./project-catalog.js";
import { useResourceCache } from "./resource-cache.js";
import { publicSandbox } from "../publicSandbox.js";
import { AccountLink } from "./AccountLink.js";

const peoplePath = adminApi + "/users";
const peoplePage = accountPageSchema(personSchema);
const projectsPage = accountPageSchema(personProjectSchema);
const availableProjectsPage = accountPageSchema(projectAccessRowSchema);
const nullResult = z.null();
function PersonProjects({ person, roles, refresh, id, onChangeRole, onRecovery }: {
  person: Person; roles: ExternalRole[]; refresh: number; id: string; onChangeRole?: () => void; onRecovery?: () => void;
}) {
  const text = useAccountText();
  const { language } = useWorkbenchLanguage();
  const [offset, setOffset] = useState(0);
  const state = useAccountResource(`${peoplePath}/${person.id}/projects?offset=${offset}`, projectsPage, refresh);
  return <div id={id} className="account-person-projects">
    <h3 id={id + "-title"} className="account-person-projects-title">{text("employeeProjects")}</h3>
    {!state?.data ? <AccountLoader failure={state?.failure} /> : <>
      {state.data.items.length === 0 ? <p className="account-muted">{text("noEmployeeProjects")}</p> :
        <ul aria-labelledby={id + "-title"}>{state.data.items.map(project => {
          const role = roles.find(item => item.roleId === project.roleId);
          const projectRole = project.roleId === null ? text("admin") : role && roleName(role, language);
          return <li key={project.projectKey}>
            <AccountLink page="projects" project={project.projectKey}>{project.name}</AccountLink>
            {projectRole && <span className="account-person-project-role">{projectRole}</span>}
          </li>;
        })}</ul>}
      <AccountPager offset={offset} nextOffset={state.data.nextOffset} onPage={setOffset} />
    </>}
    {(onChangeRole || onRecovery) && <div className="account-row-actions account-person-tools">
      {onChangeRole && <Button icon="pencil" onClick={onChangeRole}>{text("instanceRole")}</Button>}
      {onRecovery && <Button icon="link" onClick={onRecovery}>{text("recovery")}</Button>}
    </div>}
  </div>;
}

function EditPersonRole({ person, roles, onClose, onSave }: {
  person: Person; roles: ExternalRole[]; onClose: () => void; onSave: (role: PersonRoleInput) => Promise<void>;
}) {
  const text = useAccountText();
  const [globalRole, setGlobalRole] = useState<string>(person.globalRole);
  const [role, setRole] = useState(person.defaultRole ?? roles.find(item => item.roleId === "developer")?.roleId ?? roles[0]?.roleId ?? "");
  const [projectKeys, setProjectKeys] = useState<string[]>([]);
  const promoting = person.globalRole === "Member" && globalRole === "Admin";
  const demoting = person.globalRole === "Admin" && globalRole === "Member";
  return <AccountDialog title={text("instanceRole")} actionLabel={text("save")} onClose={onClose}
    disabled={globalRole === person.globalRole || globalRole === "Member" && !role}
    onSubmit={() => onSave(globalRole === "Admin" ? { globalRole, defaultRole: null } : { globalRole: "Member", defaultRole: role, projectKeys })}>
    <p data-private=""><strong>{person.name}</strong></p>
    <AccountSelectField label={text("instanceRole")} value={globalRole} onChange={setGlobalRole}
      options={[{ value: "Admin", label: text("admin") }, { value: "Member", label: text("member") }]} />
    {globalRole === "Member" && <div className="account-field"><span>{text("defaultRole")}</span>
      <RoleSelect roles={roles} label={text("defaultRole")} value={role} onChange={setRole} flat={false} />
    </div>}
    {promoting && <p className="account-muted">{text("promoteHelp")}</p>}
    {demoting && <DemotionProjects selected={projectKeys} onChange={setProjectKeys} />}
  </AccountDialog>;
}

function DemotionProjects({ selected, onChange }: { selected: string[]; onChange: (keys: string[]) => void }) {
  const text = useAccountText();
  const [offset, setOffset] = useState(0);
  const state = useAccountResource(adminApi + "/projects?offset=" + offset, availableProjectsPage);
  return <fieldset className="account-checks">
    <legend>{text("employeeProjects")}</legend>
    <p className="account-muted">{text("demoteHelp")}</p>
    {!state?.data ? <AccountLoader failure={state?.failure} /> : <>
      {state.data.items.map(project => {
        const checked = selected.includes(project.projectKey);
        return <label key={project.projectKey}>
          <Checkbox  checked={checked} disabled={!checked && selected.length >= maxDemotionProjects}
            onChange={event => onChange(event.target.checked ? [...selected, project.projectKey] : selected.filter(key => key !== project.projectKey))} />
          {project.name}
        </label>;
      })}
      <AccountPager offset={offset} nextOffset={state.data.nextOffset} onPage={setOffset} />
    </>}
  </fieldset>;
}

export function People({ client, csrf, selfId, onSessionEnded }: { client: DesignClient; csrf: string; selfId: string; onSessionEnded(): void }) {
  const text = useAccountText();
  const request = useAccountRequest();
  const cache = useResourceCache();
  const { language } = useWorkbenchLanguage();
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [expanded, setExpanded] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [pending, setPending] = useState<{ person: Person; action: "remove" | "role" | "recover" }>();
  const [recoveryLink, setRecoveryLink] = useState<string>();
  const update = useAccountAction();
  const { roles, adminCount, failure: roleFailure, ready } = useRoles(refresh);
  const state = useAccountResource(peoplePath + "?offset=" + offset, peoplePage, refresh);
  const modified = () => setRefresh(value => value + 1);
  const target = (person: Person) => `${peoplePath}/${person.id}`;

  async function changeRole(person: Person, role: PersonRoleInput) {
    await request(target(person), nullResult, { csrf, method: "PATCH", headers: versionHeaders(person.version), body: role });
    if (person.id === selfId && role.globalRole !== person.globalRole) {
      onSessionEnded();
      return;
    }
    if (!publicSandbox && role.globalRole !== person.globalRole) invalidateProjectCatalog(cache, client);
    setPending(undefined);
    modified();
  }

  async function remove(person: Person) {
    await request(target(person), nullResult, { csrf, method: "DELETE", headers: versionHeaders(person.version), body: {} });
    if (person.id === selfId) {
      onSessionEnded();
      return;
    }
    if (!publicSandbox) invalidateProjectCatalog(cache, client);
    setPending(undefined);
    setOffset(0);
    modified();
  }

  async function recover(person: Person, fields: FormData) {
    const result = await request(target(person) + "/recovery", issuedLinkSchema, {
      csrf, method: "POST", headers: versionHeaders(person.version),
      body: { email: fields.get("email"), currentPassword: fields.get("password") },
    });
    setPending(undefined);
    setRecoveryLink(result.url);
    modified();
  }

  return <>
    <AccountHeading title={text("directory")} action={<Button variant="primary" icon="plus" disabled={!ready} onClick={() => setCreating(!creating)}>{text("invite")}</Button>} />
    <div className="account-people-layout">
      <section className="account-employee-list">
        <h2>{text("people")}</h2>
        <AccountError failure={update.failure ?? roleFailure} />
        {state?.data ? <>
          <div className="account-list">
            {state.data.items.map(person => {
              const isAdmin = person.globalRole === "Admin";
              const isSelf = person.id === selfId;
              const canEdit = !publicSandbox || !isSelf;
              const canRemove = canEdit && (!isAdmin || (adminCount ?? 0) > 1);
              const canRecover = !publicSandbox && !isSelf;
              const open = expanded === person.id;
              const detailsId = `person-projects-${person.id}`;
              return <div className="account-list-item" key={person.id}>
                <div className="account-list-row account-person-row">
                  <div className="account-row-person">
                    <Avatar name={person.name} />
                    <div className="account-row-identity">
                      <div className="account-name-line">
                        <strong data-private="" id={`person-${person.id}`}>{person.name}</strong>
                        <Badge>{isAdmin ? text("admin") : projectCountText(person.projectCount, language)}</Badge>
                      </div>
                      <small data-private="">{person.email}</small>
                    </div>
                  </div>
                  <div className="account-row-role">
                    {isAdmin ? <span className="account-muted">{text("adminAccess")}</span>
                      : <RoleSelect label={text("defaultRole")} roles={roles} value={person.defaultRole ?? ""}
                        disabled={update.busy || !ready} onChange={value => void update.run(() => changeRole(person, { globalRole: "Member", defaultRole: value }))} />}
                  </div>
                  <div className="account-row-actions account-employee-actions">
                    {canRemove && <AccountIconButton label={text("deletePerson")} icon="trash" danger descriptionId={`person-${person.id}`} onClick={() => setPending({ person, action: "remove" })} />}
                    <AccountIconButton label={text("employeeProjects")} icon="arrow" expanded={open} controlsId={open ? detailsId : undefined}
                      descriptionId={`person-${person.id}`} onClick={() => setExpanded(open ? undefined : person.id)} />
                  </div>
                </div>
                {open && <PersonProjects id={detailsId} person={person} roles={roles} refresh={refresh}
                  onChangeRole={canEdit ? () => setPending({ person, action: "role" }) : undefined}
                  onRecovery={canRecover ? () => setPending({ person, action: "recover" }) : undefined} />}
              </div>;
            })}
          </div>
          <AccountPager offset={offset} nextOffset={state.data.nextOffset} onPage={setOffset} />
        </> : <AccountLoader failure={state?.failure} />}
      </section>
      <InvitationList roles={roles} csrf={csrf} creating={creating} setCreating={setCreating} />
    </div>
    {pending?.action === "role" && <EditPersonRole person={pending.person} roles={roles}
      onClose={() => setPending(undefined)} onSave={role => changeRole(pending.person, role)} />}
    {pending?.action === "remove" && <AccountDialog title={text("deletePerson")} actionLabel={text("remove")}
      danger onClose={() => setPending(undefined)} onSubmit={() => remove(pending.person)}>
      <p data-private=""><strong>{pending.person.name}</strong></p><p className="account-muted">{text("disablePersonHelp")}</p>
    </AccountDialog>}
    {pending?.action === "recover" && <AccountDialog title={text("recovery")} actionLabel={text("confirm")}
      onClose={() => setPending(undefined)} onSubmit={fields => recover(pending.person, fields)}>
      <p data-private=""><strong>{pending.person.name}</strong></p><p className="account-muted">{text("recoveryHelp")}</p>
      <AccountField label={text("newEmail")}><Input containerClassName="design-inline-field" name="email" type="text" inputMode="email" required data-dialog-autofocus="" data-private="" /></AccountField>
      <AccountField label={text("currentPassword")}><Input containerClassName="design-inline-field" name="password" type="password" autoComplete="current-password" required /></AccountField>
    </AccountDialog>}
    {recoveryLink && <AccountDialog title={text("recoveryReady")} actionLabel={text("close")}
      onClose={() => setRecoveryLink(undefined)} onSubmit={async () => { setRecoveryLink(undefined); }}>
      <LinkResult url={recoveryLink} />
    </AccountDialog>}
  </>;
}
