import { DesignError } from '../../contracts/design-error.js';
import { permissionSchema, type ProjectPermission } from '../../contracts/external-access.js';
import type { OperationName } from '../../contracts/operations.js';
import type { ProjectTarget } from './project-protocol.js';
import type { Scope, Subject } from './subjects.js';

export function canUseGitProfiles(subject: Subject): boolean {
  return subject.kind === 'human' && subject.globalRole === 'Admin';
}

type Target = 'instance' | 'project' | 'system' | 'asset' | 'recent' | 'clone' | 'trash';
interface Rule {
  readonly permissions?: readonly ProjectPermission[];
  readonly adminOnly?: true;
  readonly target: Target;
  readonly scope: Scope;
  readonly write?: true;
  readonly browser?: true;
  readonly availability?: 'closed' | 'legacy';
}

const catalog = { target: 'instance', scope: 'read' } as const;
const visual = { target: 'project', scope: 'read' } as const;
const inspect = visual;
const source = { ...visual, permissions: ['canvas.edit'] } as const;
const system = { ...visual, target: 'system' } as const;
const edit = { ...visual, permissions: ['canvas.edit'], scope: 'edit', write: true } as const;
const readComments = { ...visual, permissions: ['comments.read'] } as const;
const review = { ...visual, permissions: ['comments.write'], scope: 'review', write: true } as const;
const drawOrComment = { ...review, permissions: ['comments.write', 'drawing.annotate'] } as const;
const humanReview = { ...review, browser: true } as const;
const deferredEdit = { ...edit, availability: 'closed' } as const;
const systemEdit = { ...edit, permissions: ['design_systems.manage'], target: 'system' } as const;
const manage = { ...edit, permissions: ['projects.manage'], scope: 'admin' } as const;
const create = { ...manage, target: 'instance' } as const;
const legacy = { ...create, availability: 'legacy' } as const;

export const externalPolicy = {
  design_list_projects: catalog,
  design_get_guide: catalog,
  design_list_recents: catalog,
  design_touch_recent: { ...catalog, target: 'recent', write: true },
  design_save_ui_state: { ...visual, write: true },
  design_list_design_systems: catalog,
  design_query_graph: visual,
  design_get_context: visual,
  design_render: visual,
  design_list_annotations: visual,
  design_list_artboard_approvals: visual,
  design_list_screen_transitions: visual,
  design_get_system: inspect,
  design_get_design_system: inspect,
  design_get_system_catalog: inspect,
  design_get_project_brief: source,
  design_find_elements: inspect,
  design_find_usages: inspect,
  design_inspect: inspect,
  design_list_project_component_dirs: inspect,
  design_validate: inspect,
  design_prepare_handoff: { ...source, permissions: ['comments.read'] },
  design_browse_design_system: system,
  design_list_ds_docs: system,
  design_get_ds_doc: system,
  design_screenshot_design_system: system,
  design_validate_design_system: system,
  design_list_comments: readComments,
  design_get_comment_evidence: readComments,
  design_screenshot_artboard: visual,
  design_screenshot_region: visual,
  design_screenshot_comment: readComments,
  design_export: { ...inspect, scope: 'export' },
  design_prepare_source_export: { ...visual, adminOnly: true, scope: 'export' },
  design_get_source_export: { ...visual, adminOnly: true, scope: 'export' },
  design_create_comment: drawOrComment,
  design_reply_comment: review,
  design_upload_review_attachment: { ...drawOrComment, permissions: [...drawOrComment.permissions, 'approvals.set_status'] },
  design_set_comment_status: humanReview,
  design_delete_comment: humanReview,
  design_mark_addressed: { ...edit, availability: 'closed' },
  design_set_artboard_approval: { ...review, permissions: ['approvals.set_status'] },
  design_list_workflow_statuses: visual,
  design_get_artboard_workflow: visual,
  design_set_artboard_workflow: { ...review, permissions: ['approvals.set_status'] },
  design_manage_workflow_statuses: edit,
  design_list_project_events: visual,
  design_list_trash: { ...edit, scope: 'read', write: undefined },
  design_restore_entity: edit,
  design_ensure_project_canvas: edit,
  design_apply_changes: edit,
  design_patch_files: edit,
  design_extract_html_component: edit,
  design_mutate_topology: edit,
  design_batch_topology: edit,
  design_rename_canvas: edit,
  design_create_artboard: edit,
  design_duplicate_artboard: edit,
  design_set_artboard_reference: edit,
  design_layout_page: edit,
  design_mutate_annotation: edit,
  design_set_artboard_appearance: edit,
  design_set_screen_transitions: edit,
  design_manage_project_component_dirs: edit,
  design_delete_artboard: edit,
  design_restore_artboard: edit,
  design_restore_snapshot: edit,
  design_list_assets: { ...inspect, target: 'asset' },
  design_upload_asset: { ...edit, target: 'asset' },
  design_delete_asset: { ...deferredEdit, target: 'asset' },
  design_import: deferredEdit,
  design_set_design_system_tokens: systemEdit,
  design_manage_design_system_themes: systemEdit,
  design_upsert_ds_doc: systemEdit,
  design_delete_ds_doc: systemEdit,
  design_upsert_design_system_component: systemEdit,
  design_delete_design_system_component: systemEdit,
  design_apply_design_system_files: systemEdit,
  design_create_project: create,
  design_clone_project: { ...manage, target: 'clone' },
  design_edit_project_metadata: manage,
  design_update_project: manage,
  design_archive_project: manage,
  design_restore_archived_project: { ...manage, target: 'trash' },
  design_purge_project: { ...manage, target: 'trash', browser: true },
  design_set_project_design_system: edit,
  design_create_design_system: { ...systemEdit, target: 'instance' },
  design_archive_design_system: systemEdit,
  design_purge_design_system: systemEdit,
  design_open_project: legacy,
  design_remove_project: legacy,
  design_register_design_system: legacy,
  design_clone_design_system: legacy,
  design_update_design_system: legacy,
  design_remove_design_system: legacy,
  design_git_commit: legacy,
  design_publish_changes: legacy,
  design_get_publication_status: legacy,
} satisfies Record<OperationName, Rule>;

export type AuthorizedTarget = {
  projectKey: string;
  workingCopyId: string;
  entityIds: readonly string[];
  sourceRevision?: string;
  aclVersion: number;
  role: string;
  permissions: readonly ProjectPermission[];
};

export function ruleFor(name: OperationName): Rule {
  return externalPolicy[name];
}

export function projectPermissions(subject: Subject, target?: ProjectTarget): ProjectPermission[] {
  const permissions = subject.globalRole === 'Admin' ? permissionSchema.options : target?.permissions ?? [];
  return [...new Set(permissions.includes('comments.write') ? [...permissions, 'comments.read' as const] : permissions)];
}

export function permits(subject: Subject, name: OperationName, target?: ProjectTarget, instancePermissions: readonly ProjectPermission[] = []): boolean {
  const rule = ruleFor(name);
  if (rule.availability || !subject.scopes.includes(rule.scope) || rule.browser && subject.kind !== 'human') return false;
  if (subject.globalRole === 'Admin') return true;
  if (rule.adminOnly || target && !target.roleId) return false;
  const permissions = target ? projectPermissions(subject, target) : instancePermissions;
  return rule.permissions ? rule.permissions.some(permission => permissions.includes(permission)) :
    Boolean(target) || rule.target === 'instance' || rule.target === 'system' || rule.target === 'recent' || name === 'design_list_assets';
}

export const unavailableTarget = () => new DesignError('missing_reference', 'Resource unavailable.');
export const forbidden = () => new DesignError('forbidden', 'Action unavailable for this credential or project role.');

export function authorize(subject: Subject, action: OperationName, target?: ProjectTarget, instancePermissions?: readonly ProjectPermission[]): AuthorizedTarget | undefined {
  const role = subject.globalRole === 'Admin' ? 'Admin' : target?.roleId;
  if (target && !role) throw unavailableTarget();
  if (!permits(subject, action, target, instancePermissions)) throw forbidden();
  if (target && role) return { projectKey: target.projectKey, workingCopyId: target.workingCopyId,
    entityIds: [], aclVersion: target.aclVersion, role, permissions: projectPermissions(subject, target) };
}
