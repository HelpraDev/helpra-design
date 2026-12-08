import type { OperationName } from '../../../contracts/operations.js';

const projectSourceWrites: ReadonlySet<OperationName> = new Set([
  'design_apply_changes', 'design_patch_files', 'design_restore_snapshot', 'design_extract_html_component', 'design_upload_asset',
  'design_ensure_project_canvas', 'design_mutate_topology', 'design_batch_topology', 'design_rename_canvas',
  'design_create_artboard', 'design_duplicate_artboard', 'design_set_artboard_reference', 'design_layout_page',
  'design_mutate_annotation', 'design_set_artboard_appearance', 'design_set_screen_transitions',
  'design_manage_project_component_dirs', 'design_edit_project_metadata', 'design_update_project', 'design_set_project_design_system',
]);

export const writesProjectSource = (operation: OperationName) => projectSourceWrites.has(operation);
