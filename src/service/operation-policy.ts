import { operationSchemas } from '../contracts/operations.js';
import type { OperationActor, OperationName } from '../contracts/operations.js';
import type { ServiceMode } from '../contracts/service.types.js';

const remoteReads = new Set<OperationName>([
 'design_list_projects', 'design_get_guide', 'design_query_graph', 'design_get_context', 'design_get_system', 'design_get_design_system', 'design_get_system_catalog', 'design_find_usages', 'design_find_elements', 'design_get_project_brief',
 'design_inspect', 'design_list_annotations', 'design_list_artboard_approvals', 'design_list_screen_transitions', 'design_list_comments', 'design_get_comment_evidence',
 'design_prepare_handoff', 'design_render', 'design_screenshot_artboard', 'design_screenshot_region',
 'design_screenshot_comment', 'design_export',
 'design_prepare_source_export', 'design_get_source_export', 'design_list_project_component_dirs', 'design_list_assets',
]);
const serverHumanWrites = new Set<OperationName>([
 'design_save_ui_state', 'design_upload_review_attachment', 'design_create_comment', 'design_reply_comment', 'design_set_comment_status', 'design_delete_comment',
]);
const humanLocalOnly = new Set<OperationName>([
 'design_update_project', 'design_edit_project_metadata', 'design_remove_project', 'design_list_recents', 'design_touch_recent',
]);
const hostOnly = new Set<OperationName>([
 'design_open_project', 'design_register_design_system', 'design_clone_design_system', 'design_update_design_system', 'design_remove_design_system',
]);
const humanReviewWrites = new Set<OperationName>(['design_set_comment_status', 'design_delete_comment', 'design_delete_artboard', 'design_restore_artboard']);
const localWorkflowTools = new Set<OperationName>(['design_list_workflow_statuses', 'design_get_artboard_workflow',
 'design_set_artboard_workflow', 'design_manage_workflow_statuses', 'design_list_project_events', 'design_list_trash', 'design_restore_entity']);

function isOperationName(name: string): name is OperationName {
 return Object.hasOwn(operationSchemas, name);
}

export function cliOperationActor(name: string): 'human' | 'agent' {
 if (!isOperationName(name)) return 'agent';
 return humanLocalOnly.has(name) || humanReviewWrites.has(name) || hostOnly.has(name) || ['design_clone_project', 'design_import', 'design_purge_project', 'design_purge_design_system'].includes(name) ? 'human' : 'agent';
}

export function operationAllowed(name: OperationName, actor: OperationActor, mode: ServiceMode): boolean {
 if (mode === 'external') return false;
 if (localWorkflowTools.has(name)) return mode === 'local';
 if (name === 'design_git_commit') return mode === 'local';
 if (name === 'design_publish_changes' || name === 'design_get_publication_status') return mode === 'server' && actor.kind === 'agent' && actor.canPublish === true;
 if (mode === 'server') return remoteReads.has(name) || actor.kind === 'human' && serverHumanWrites.has(name);
 if (mode === 'remote' && name === 'design_update_project') return false;
 if (hostOnly.has(name)) return actor.kind === 'human' && actor.trustedLocal;
 if (name === 'design_purge_project' || name === 'design_purge_design_system') return actor.kind === 'human' && actor.trustedLocal;
 if (name === 'design_set_design_system_tokens' && actor.kind === 'human') return actor.trustedLocal;
 if (humanLocalOnly.has(name)) return actor.kind === 'human' && actor.trustedLocal;
 if (name === 'design_ensure_project_canvas') return actor.kind === 'human';
 if (humanReviewWrites.has(name)) return actor.kind === 'human';
 if (name === 'design_mark_addressed') return actor.kind === 'agent';
 return true;
}
