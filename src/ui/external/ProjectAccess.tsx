import { Input, Button as UiButton } from "@helpra/ui/primitives";
import { useState } from "react";
import { z } from "zod";
import {
  accountPageSchema, projectAccessRowSchema, projectMemberSchema, type ExternalRole, type ProjectAccessRow, type ProjectMember,
} from "../../contracts/external-account.js";
import { Button } from "../primitives.js";
import { contextSchema } from "../models.js";
import { ProjectMemberCount } from "../ProjectMemberCount.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { AccountDialog, AccountError, AccountField, AccountIconButton, AccountLoader, AccountPager, Avatar, RoleSelect } from "./AccountControls.js";
import { AccountHeading } from "./AccountShell.js";
import { adminApi, projectAccountAction, savedMembershipSchema, useAccountRequest, versionHeaders } from "./account-api.js";
import { projectCountText, useAccountText } from "./account-copy.js";
import { useAccountAction, useAccountResource } from "./account-resource.js";
import { ExternalAuthError } from "./api.js";
import { RepositoryBinding } from "./RepositoryBinding.js";
import { useRoles } from "./RoleEditor.js";
import type { DesignClient } from "../api.js";
import { StatusSettings } from "../workflow/StatusSettings.js";
import { useWorkflowText } from "../workflow/workflowCopy.js";
import { useResourceCache } from "./resource-cache.js";
import { invalidateProjectCatalog, refreshProjectCatalog, syncProjectMemberCount } from "./project-catalog.js";
import { saveProjectMembership } from "./project-membership-action.js";
import { AddProjectMember } from "./AddProjectMember.js";
import { publicSandbox } from "../publicSandbox.js";
import { useProjectAccessScroll } from "./useProjectAccessScroll.js";

const projectRoute = adminApi + "/projects";
const projectsPage = accountPageSchema(projectAccessRowSchema);
const membersPage = accountPageSchema(projectMemberSchema);
const renamedSchema = z.object({ contentRevision: z.string() });
const archivedSchema = z.object({ trashId: z.uuid() });

function ProjectMembers({ project, csrf, roles, refresh, onAdd, onSaved, onRecover, client }: {
  project: ProjectAccessRow; csrf: string; roles: ExternalRole[]; refresh: number; client: DesignClient;
  onAdd: () => void; onSaved: (memberCount: number) => void; onRecover: () => void | Promise<void>;
}) {
  const text = useAccountText();
  const request = useAccountRequest();
  const workflowText = useWorkflowText();
  const [offset, setOffset] = useState(0);
  const [statusSettings, setStatusSettings] = useState(false);
  const [removing, setRemoving] = useState<ProjectMember>();
  const action = useAccountAction();
  const path = `${projectRoute}/${project.projectKey}/members`;
  const state = useAccountResource(path + "?offset=" + offset, membersPage, refresh);

  async function update(person: ProjectMember, roleId: string | null, remove = false) {
    const { memberCount } = await saveProjectMembership(() => request(path + "/" + person.id, savedMembershipSchema, { csrf,
      method: remove ? "DELETE" : "PUT", headers: versionHeaders(person.version),
      body: remove ? undefined : { overrideRole: roleId } }), onRecover);
    if (remove) { setRemoving(undefined); setOffset(0); }
    onSaved(memberCount);
  }

  return <section className="account-project-details">
    <RepositoryBinding projectKey={project.projectKey} csrf={csrf} />
    {!publicSandbox && statusSettings && <StatusSettings client={client} workingCopyId={project.workingCopyId} canMove onClose={() => setStatusSettings(false)} />}
    <div className="account-section-heading">
      <h3>{text("participants")}</h3>
      <div className="account-row-actions">
        {!publicSandbox && <AccountIconButton label={workflowText("settings")} icon="settings" onClick={() => setStatusSettings(true)} />}
        <Button variant="primary" icon="plus" className="account-project-add" onClick={onAdd}>{text("add")}</Button>
      </div>
    </div>
    <AccountError failure={action.failure} />
    {state?.data ? <>
      {!state.data.items.length && <p className="account-muted">{text("adminsOnly")}</p>}
      <div className="account-list">
        {state.data.items.map(person => <div className="account-list-row account-member-row" key={person.id}>
          <div className="account-row-person"><Avatar name={person.name} /><div className="account-row-identity">
            <strong data-private="">{person.name}</strong><small data-private="">{person.email}</small>
          </div></div>
          <div className="account-row-role">
            <RoleSelect label={text("role")} roles={roles} value={person.overrideRole ?? person.joinedRole}
              extra={person.overrideRole === null ? [] : [{ value: "", label: text("useJoinedRole") }]}
              disabled={action.busy} onChange={role => void action.run(() => update(person, role || null))} />
          </div>
          <AccountIconButton label={text("removeMember")} icon="trash" danger onClick={() => setRemoving(person)} />
        </div>)}
      </div>
      <AccountPager offset={offset} nextOffset={state.data.nextOffset} onPage={setOffset} />
    </> : <AccountLoader failure={state?.failure} />}
    {removing && <AccountDialog title={text("removeMember")} actionLabel={text("revoke")} danger
      disabled={!state.data?.items.some(person => person.id === removing.id && person.version === removing.version)}
      onClose={() => setRemoving(undefined)} onSubmit={() => update(removing, null, true)}>
      <p data-private=""><strong>{removing.name}</strong></p><p className="account-muted">{text("removeMemberHelp")}</p>
    </AccountDialog>}
  </section>;
}

export function ProjectAccess({ csrf, client }: { csrf: string; client: DesignClient }) {
  const text = useAccountText();
  const cache = useResourceCache();
  const { language } = useWorkbenchLanguage();
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [selectedProject] = useState(() => z.uuid().safeParse(new URLSearchParams(location.search).get("project")).data);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>();
  const [adding, setAdding] = useState<ProjectAccessRow>();
  const [pending, setPending] = useState<{ project: ProjectAccessRow; action: "rename" | "delete" }>();
  const { section, beforeClosing } = useProjectAccessScroll();
  const query = new URLSearchParams({ offset: String(offset), ...(selectedProject ? { project: selectedProject } : {}) });
  const state = useAccountResource(`${projectRoute}?${query}`, projectsPage, refresh);
  const { roles, failure } = useRoles();
  const modified = () => setRefresh(value => value + 1);

  function membershipSaved(project: ProjectAccessRow, memberCount: number) {
    if (!publicSandbox) syncProjectMemberCount(cache, client, project.workingCopyId, memberCount);
    modified();
  }

  function recoverMembership() {
    modified();
    if (!publicSandbox) return refreshProjectCatalog(cache, client);
  }

  async function run(project: ProjectAccessRow, act: "rename" | "delete", fields: FormData) {
    const { workingCopyId } = project;
    const ctx = await projectAccountAction("design_get_context", { workingCopyId, detail: "summary" }, contextSchema, csrf);
    if (ctx.manifest?.name !== project.name) throw new ExternalAuthError("source_conflict");
    const source = { workingCopyId, expectedRevision: ctx.contentRevision };
    if (act === "rename") {
      await projectAccountAction("design_update_project", { ...source, name: fields.get("name") }, renamedSchema, csrf);
    } else {
      await projectAccountAction("design_archive_project", source, archivedSchema, csrf);
      if (state.data?.items.length === 1) setOffset(0);
      setExpanded(current => {
        if (!current?.has(project.projectKey)) return current;
        const next = new Set(current);
        next.delete(project.projectKey);
        return next;
      });
    }
    if (!publicSandbox) invalidateProjectCatalog(cache, client);
    setPending(undefined);
    modified();
  }

  const projects = state?.data?.items;
  const initialProject = projects?.find(item => item.projectKey === selectedProject) ?? projects?.[0];

  function toggleProject(key: string, active: boolean) {
    if (active) beforeClosing();
    setExpanded(current => {
      const next = new Set(current ?? (initialProject ? [initialProject.projectKey] : []));
      if (active) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  return <>
    <AccountHeading title={text("projects")} />
    <section ref={section} className="account-projects">
      <AccountError failure={failure} />
      {state?.data ? <>
        {state.data.items.length === 0 && <p className="account-muted">{text("noProjects")}</p>}
        <div className="account-list">
          {state.data.items.map(project => {
            const active = expanded?.has(project.projectKey) ?? project.projectKey === initialProject?.projectKey;
            const toggle = () => toggleProject(project.projectKey, active);
            return <div className="account-list-item" key={project.projectKey}>
              <div className="account-list-row account-project-row">
                <div className="account-project-identity">
                  <div className="account-project-name">
                    <UiButton variant="ghost" size="sm" type="button" aria-expanded={active} id={`project-access-${project.projectKey}`}
                      onClick={toggle}><strong>{project.name}</strong></UiButton>
                    <ProjectMemberCount count={project.memberCount} label={projectCountText(project.memberCount, language, true)} />
                    {!publicSandbox && <AccountIconButton label={text("renameProject")} icon="pencil" descriptionId={`project-access-${project.projectKey}`}
                      onClick={() => setPending({ project, action: "rename" })} />}
                  </div>
                </div>
                <div className="account-row-actions">
                  {!publicSandbox && <AccountIconButton label={text("deleteProject")} icon="trash" danger descriptionId={`project-access-${project.projectKey}`} onClick={() => setPending({ project, action: "delete" })} />}
                  <AccountIconButton label={text("participants")} icon="arrow" expanded={active} descriptionId={`project-access-${project.projectKey}`}
                    onClick={toggle} />
                </div>
              </div>
              {active && <ProjectMembers project={project} roles={roles} csrf={csrf} refresh={refresh} client={client}
                onAdd={() => setAdding(project)} onSaved={count => membershipSaved(project, count)} onRecover={recoverMembership} />}
            </div>;
          })}
        </div>
        <AccountPager offset={offset} nextOffset={state.data.nextOffset} onPage={value => { setExpanded(undefined); setOffset(value); }} />
      </> : <AccountLoader failure={state?.failure} />}
    </section>
    {adding && <AddProjectMember projectKey={adding.projectKey} available={projects?.some(project => project.projectKey === adding.projectKey) ?? false}
      csrf={csrf} refresh={refresh} onRecover={recoverMembership} onSaved={count => membershipSaved(adding, count)} onClose={() => setAdding(undefined)} />}
    {!publicSandbox && pending && <AccountDialog title={text(pending.action === "rename" ? "renameProject" : "deleteProject")}
      actionLabel={text(pending.action === "rename" ? "save" : "remove")} danger={pending.action === "delete"}
      onClose={() => setPending(undefined)} onSubmit={fields => run(pending.project, pending.action, fields)}>
      {pending.action === "rename" ? <AccountField label={text("projectName")}><Input containerClassName="design-inline-field" data-dialog-autofocus="" name="name" required
        maxLength={120} defaultValue={pending.project.name} /></AccountField>
        : <><p><strong>{pending.project.name}</strong></p><p className="account-muted">{text("deleteProjectHelp")}</p></>}
    </AccountDialog>}
  </>;
}
