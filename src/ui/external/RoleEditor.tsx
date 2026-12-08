import { browserUuid } from '../../shared/browser-uuid.js';
import { Switch, Button as UiButton } from "@helpra/ui/primitives";
import { Input, Textarea } from "@helpra/ui/primitives";
import { useId, useState, type FormEvent } from "react";
import { externalRolesSchema, permissions, type ExternalRole } from "../../contracts/external-account.js";
import type { ProjectPermission } from "../../contracts/external-access.js";
import { Badge, Button } from "../primitives.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { AccountDialog, AccountField, AccountLoader } from "./AccountControls.js";
import { AccountHeading } from "./AccountShell.js";
import { adminApi, useAccountRequest, versionHeaders } from "./account-api.js";
import { permissionLabels, roleName, useAccountText } from "./account-copy.js";
import { useAccountAction, useAccountResource } from "./account-resource.js";

const roleRoute = adminApi + "/roles";
const noRoles: ExternalRole[] = [];
export function useRoles(refresh = 0) {
  const state = useAccountResource(roleRoute, externalRolesSchema, refresh);
  return { roles: state.data?.roles ?? noRoles, adminCount: state.data?.adminCount, ready: Boolean(state.data), failure: state.failure };
}

type RoleFields = { name: string; description: string; permissions: ProjectPermission[] };
type EditorRole = { kind: "admin" } | { kind: "new" } | { kind: "existing"; value: ExternalRole };
const admin = { kind: "admin" } as const;

const permissionDescriptions: Record<ProjectPermission, readonly [string, string]> = {
  "projects.manage": ["Создавать проекты и менять их настройки.", "Create projects and change their settings."],
  "canvas.edit": ["Редактировать холсты и макеты, назначать дизайн-систему проекту.", "Edit canvases and artboards and assign a design system to a project."],
  "comments.read": ["Просматривать обсуждения на макетах.", "View artboard discussions."],
  "comments.write": ["Оставлять комментарии и отвечать в обсуждениях.", "Add comments and reply to discussions."],
  "drawing.annotate": ["Добавлять пометки поверх макетов.", "Add annotations on top of artboards."],
  "approvals.set_status": ["Менять статус макета, например отправить на согласование.", "Change an artboard’s status, for example to send it for approval."],
  "design_systems.manage": ["Создавать и редактировать дизайн-системы. Удалять можно только свои.", "Create and edit design systems and delete your own."],
};
const builtinDescriptions: Record<string, readonly [string, string]> = {
  designer: ["Работает с холстами и дизайн-системами.", "Works with canvases and design systems."],
  client: ["Обсуждает и согласовывает макеты.", "Discusses and approves artboards."],
  developer: ["Просматривает макеты и участвует в обсуждениях.", "Views artboards and participates in discussions."],
};
const adminDesignSystemDescription = ["Создавать, редактировать и удалять любые дизайн-системы.", "Create, edit and delete any design system."] as const;

function RoleForm({ selection, pending, onSave, onRevert, onDelete }: {
  selection: EditorRole; pending: boolean; onSave(fields: RoleFields): void; onRevert(): void; onDelete(role: ExternalRole): void;
}) {
  const { language } = useWorkbenchLanguage();
  const text = useAccountText();
  const languageIndex = language === "ru" ? 0 : 1;
  const id = useId();
  const role = selection.kind === "existing" ? selection.value : undefined;
  const locked = selection.kind === "admin";
  const existingDescription = role?.description || (role?.isSystem && builtinDescriptions[role.roleId]?.[languageIndex]) || "";
  const [name, setName] = useState(role ? roleName(role, language) : "");
  const [description, setDescription] = useState(existingDescription);
  const [chosen, setChosen] = useState(() => new Set(locked ? permissions : role?.permissions));
  const unchanged = Boolean(role && name.trim() === roleName(role, language) && description.trim() === existingDescription &&
    chosen.size === role.permissions.length && role.permissions.every(permission => chosen.has(permission)));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || unchanged || pending || !name.trim()) return;
    onSave({ name: role?.isSystem ? role.name : name.trim(), description: description.trim(), permissions: permissions.filter(value => chosen.has(value)) });
  }

  function toggle(permission: ProjectPermission) {
    setChosen(previous => {
      const next = new Set(previous);
      if (next.has(permission)) next.delete(permission);
      else next.add(permission);
      return next;
    });
  }

  const heading = locked ? text("admin") : role ? roleName(role, language) : text("newRole");
  return <form className="account-role-editor" aria-labelledby={`${id}-heading`} onSubmit={submit}>
    <header className="account-role-editor-header">
      <h2 id={`${id}-heading`}>{heading}</h2>
      {selection.kind !== "new" && <Badge>{text(locked ? "systemRole" : role?.isSystem ? "builtInRole" : "customRole")}</Badge>}
    </header>
    {locked ? <p className="account-muted">{text("fixedRoleHelp")}</p> : <div className="account-role-fields">
      <AccountField label={text("roleName")}><Input containerClassName="design-inline-field" autoFocus={selection.kind === "new"} name="name" maxLength={120}
        required readOnly={role?.isSystem} disabled={pending} value={name} onChange={event => setName(event.currentTarget.value)} /></AccountField>
      <AccountField label={text("roleDescription")}><Textarea containerClassName="design-inline-field" name="description" rows={2} maxLength={180} readOnly={role?.isSystem} disabled={pending}
        placeholder={text("roleDescriptionHint")} value={description} onChange={event => setDescription(event.currentTarget.value)} /></AccountField>
    </div>}
    <section aria-labelledby={`${id}-permissions`}>
      <h3 id={`${id}-permissions`}>{text("permissions")}</h3>
      <div className="account-role-permissions">
        {permissions.map(permission => {
          const label = `${id}-${permission}`;
          const description = locked && permission === "design_systems.manage" ? adminDesignSystemDescription : permissionDescriptions[permission];
          return <div key={permission} className="account-role-permission">
            <div><strong id={label}>{permissionLabels[permission][languageIndex]}</strong>
              <small id={`${label}-help`}>{description[languageIndex]}</small></div>
            <Switch checked={chosen.has(permission)}
              aria-labelledby={label} aria-describedby={`${label}-help`} disabled={locked || pending} onCheckedChange={() => toggle(permission)} />
          </div>;
        })}
      </div>
    </section>
    {!locked && <>
      <p className="account-muted">{text("baseRoleAccess")}</p>
      <div className="account-role-editor-actions">
        {role && !role.isSystem && <Button variant="ghost" className="account-remove-role" disabled={pending || role.memberCount > 0}
          aria-haspopup="dialog" onClick={() => onDelete(role)}>{text("deleteRole")}</Button>}
        <Button disabled={pending} onClick={onRevert}>{text("cancel")}</Button>
        <Button variant="primary" type="submit" disabled={pending || unchanged || !name.trim()}>{text(role ? "save" : "createRole")}</Button>
      </div>
      {role && !role.isSystem && role.memberCount > 0 && <p className="account-muted">{text("deleteRoleHelp")}</p>}
    </>}
  </form>;
}

function countMembers(memberCount: number, language: "ru" | "en"): string {
  if (language === "en") return `${memberCount} ${memberCount === 1 ? "member" : "members"}`;
  const plural = new Intl.PluralRules("ru").select(memberCount);
  return `${memberCount} ${plural === "one" ? "участник" : plural === "few" ? "участника" : "участников"}`;
}

export function RoleEditor({ csrf }: { csrf: string }) {
  const text = useAccountText();
  const request = useAccountRequest();
  const { language } = useWorkbenchLanguage();
  const [selectedId, setSelectedId] = useState<string>();
  const [draft, setDraft] = useState(false);
  const [formVersion, setFormVersion] = useState(0);
  const [removing, setRemoving] = useState<ExternalRole>();
  const state = useAccountResource(roleRoute, externalRolesSchema);
  const action = useAccountAction("toast");
  const roles = state.data?.roles ?? noRoles;
  const role = selectedId ? roles.find(item => item.roleId === selectedId) : roles.find(item => !item.isSystem) ?? roles[0];
  const selection: EditorRole = draft ? { kind: "new" } : role ? { kind: "existing", value: role } : admin;
  const activeId = draft ? undefined : role?.roleId ?? "admin";

  async function save(fields: RoleFields) {
    const original = draft ? undefined : role;
    const now = new Date().toISOString();
    const next = {
      roleId: original?.roleId ?? `role-${browserUuid()}`, ...fields, isSystem: original?.isSystem ?? false,
      version: original?.version ?? 1, memberCount: original?.memberCount ?? 0, createdAt: original?.createdAt ?? now, updatedAt: now,
    };
    await state.mutate(current => current && ({ ...current,
      roles: original ? current.roles.map(item => item.roleId === original.roleId ? next : item) : [...current.roles, next],
    }), () => request(original ? `${roleRoute}/${original.roleId}` : roleRoute, externalRolesSchema, {
      method: original ? "PATCH" : "POST", csrf, headers: original ? versionHeaders(original.version) : undefined,
      body: { ...(original ? {} : { roleId: next.roleId }), ...fields },
    }), (_, saved) => saved);
    setSelectedId(next.roleId);
    setDraft(false);
    setFormVersion(value => value + 1);
  }

  async function remove(target: ExternalRole) {
    await state.mutate(current => current && ({ ...current, roles: current.roles.filter(item => item.roleId !== target.roleId) }),
      () => request(`${roleRoute}/${target.roleId}`, externalRolesSchema, { method: "DELETE", csrf, headers: versionHeaders(target.version) }),
      (_, saved) => saved);
    setRemoving(undefined);
    setSelectedId(undefined);
  }

  function choose(roleId: string) { setSelectedId(roleId); setDraft(false); }
  function revert() { setDraft(false); setFormVersion(value => value + 1); }

  return <>
    <AccountHeading title={text("roles")} action={<Button variant="primary" icon="plus" disabled={!state.data || state.pending}
      onClick={() => { setDraft(true); setFormVersion(value => value + 1); }}>{text("newRole")}</Button>} />
    {!state.data ? <AccountLoader failure={state.failure} /> : <div className="account-roles-layout">
      <section aria-labelledby="account-roles-heading">
        <h2 id="account-roles-heading">{text("rolesList")}</h2>
        <ul className="account-roles-list">
          <li><UiButton variant="ghost" size="sm" className="account-role-row" type="button" aria-current={activeId === "admin"}
            aria-description={text("fixed")} disabled={state.pending} onClick={() => choose("admin")}>
            <span><strong>{text("admin")}</strong><small>{countMembers(state.data.adminCount, language)}</small></span>
            <Badge>{text("systemRole")}</Badge>
          </UiButton></li>
          {roles.map(item => <li key={item.roleId}><UiButton variant="ghost" size="sm" className="account-role-row" type="button" aria-current={activeId === item.roleId}
            disabled={state.pending} onClick={() => choose(item.roleId)}>
            <span><strong>{roleName(item, language)}</strong><small>{countMembers(item.memberCount, language)}</small></span>
            <Badge>{text(item.isSystem ? "builtInRole" : "customRole")}</Badge>
          </UiButton></li>)}
        </ul>
      </section>
      <RoleForm key={`${selection.kind}:${role?.roleId ?? ""}:${role?.version ?? 0}:${formVersion}:${language}`} selection={selection}
        pending={Boolean(state.pending)} onRevert={revert} onDelete={setRemoving}
        onSave={fields => void action.run(async () => {
          try { await save(fields); }
          catch (error) { void state.refresh(true); setFormVersion(value => value + 1); throw error; }
        })} />
    </div>}
    {removing && <AccountDialog title={text("deleteRole")} actionLabel={text("remove")} danger onClose={() => setRemoving(undefined)}
      onSubmit={() => remove(removing)}>
      <p><strong>{removing.name}</strong></p><p className="account-muted">{text("deleteRoleHelp")}</p>
    </AccountDialog>}
  </>;
}
