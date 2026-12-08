import { z } from 'zod';
import { hashSchema, idSchema, relativePathSchema, revisionSchema } from './common.js';
import { MAX_DOCUMENT_BYTES } from './design-system-skill.js';
import { dsHexColorSchema, dsTokenNameSchema } from './design-system-tokens.js';
import type { DesignSystemCatalogItem } from './project.js';
import { dsDocPathSchema, dsImportSpecifierSchema, dsThemeIdSchema, dsThemeSchema, dsThemesSchema } from './design-system-themes.js';
import { componentSchema } from './system.schemas.js';

const slug = relativePathSchema.pipe(z.string().max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));
const name = z.string().trim().min(1).max(200);
const systemId = { systemId: idSchema };
const write = { ...systemId, expectedRevision: revisionSchema };
const text = z.string().max(MAX_DOCUMENT_BYTES);
const doc = { ...systemId, docPath: dsDocPathSchema };
const docWrite = { ...write, docPath: dsDocPathSchema, expectedSha256: hashSchema.nullable().optional() };

export const dsTextHunkSchema = z.strictObject({
  oldText: text.min(1), newText: text, replaceAll: z.boolean().optional(),
});

export const dsDocSizeDetailsSchema = z.strictObject({
  docPath: dsDocPathSchema,
  actualBytes: z.number().int().gt(MAX_DOCUMENT_BYTES),
  limitBytes: z.literal(MAX_DOCUMENT_BYTES),
});

export const dsDocMetadataSchema = z.strictObject({
  docPath: dsDocPathSchema,
  category: z.enum(['overview', 'rules', 'docs']),
  title: z.string(),
  summary: z.string(),
  byteLength: z.number().int().nonnegative(),
  sha256: hashSchema,
  order: z.number().int().nonnegative(),
  isDefaultOverview: z.boolean(),
});
export const dsDocSchema = dsDocMetadataSchema.extend({
  markdown: z.string(),
  headings: z.array(z.strictObject({ title: z.string(), level: z.number().int().min(1).max(6), line: z.number().int().positive() })),
});
export const dsUnavailableDocumentSchema = dsDocMetadataSchema.pick({ docPath: true, title: true, order: true, isDefaultOverview: true })
  .extend({ unavailable: z.enum(['too_large', 'read_failed']) });
export const dsOverviewSchema = z.strictObject({
  contentRevision: revisionSchema,
  docs: z.array(z.union([dsDocSchema, dsUnavailableDocumentSchema])),
});
export type DesignSystemDocument = z.infer<typeof dsDocSchema>;
export type DesignSystemOverview = z.infer<typeof dsOverviewSchema>;

const component = componentSchema.pick({ id: true, name: true, variants: true, baseComponentIds: true, examples: true }).extend({
  name,
  slug,
  kind: z.enum(['react', 'html']),
  code: text.min(1),
  css: text.optional(),
  exportName: z.string().max(120).regex(/^[A-Za-z_$][\w$]*$/).optional(),
  baseComponentIds: componentSchema.shape.baseComponentIds.default([]),
  examples: componentSchema.shape.examples.default([]),
  readme: text.optional(),
});
const theme = { themeId: dsThemeIdSchema };

export const dsLifecycleSchemas = {
  design_create_design_system: z.strictObject({
    name, slug: slug.optional(), preset: z.enum(['helpra-calm', 'minimal-dtcg', 'blank']).default('helpra-calm'),
    description: z.string().trim().max(1000).optional(), rootPath: z.string().trim().min(1).max(4096).optional(),
    themes: dsThemesSchema.optional(), seedFonts: z.boolean().optional(), importSpecifier: dsImportSpecifierSchema.optional(),
  }).describe('Create a managed design system using a name and a helpra-calm, minimal-dtcg or blank preset, with at least two themes if customizing the starter set. Use the returned systemId and contentRevision for edits.'),
  design_manage_design_system_themes: z.discriminatedUnion('action', [
    z.strictObject({ ...write, action: z.literal('add'), theme: dsThemeSchema, fromThemeId: dsThemeIdSchema,
      patches: z.array(z.strictObject({ name: dsTokenNameSchema, value: dsHexColorSchema })).max(100).optional() }),
    z.strictObject({ ...write, ...theme, action: z.literal('update'), label: dsThemeSchema.shape.label.optional(),
      colorScheme: dsThemeSchema.shape.colorScheme.optional() }),
    z.strictObject({ ...write, ...theme, action: z.literal('set_default') }),
    z.strictObject({ ...write, action: z.literal('reorder'), themeIds: z.array(dsThemeIdSchema).min(2).max(64) }),
    z.strictObject({ ...write, ...theme, action: z.literal('remove'), forceDetach: z.boolean().optional() }),
  ]).describe('Change themes with systemId and the current system expectedRevision. Use add with theme and fromThemeId (optional color patches), update with themeId and label or colorScheme, set_default with themeId, reorder with every themeId in themeIds, or remove with an unused themeId (keep at least two themes).'),
  design_list_ds_docs: z.strictObject(systemId).describe('List the Markdown documents of a registered systemId in display order, with their paths, hashes and the system contentRevision.'),
  design_get_ds_doc: z.strictObject(doc).describe('Read the full Markdown and headings at docPath for systemId. Use the returned contentRevision and sha256 to prepare an edit.'),
  design_upsert_ds_doc: z.union([
    z.strictObject({ ...docWrite, markdown: text, order: z.number().int().min(0).max(1000).optional() }),
    z.strictObject({ ...docWrite, hunks: z.array(dsTextHunkSchema).min(1).max(50), order: z.number().int().min(0).max(1000).optional() }),
  ]).describe('Edit a Markdown docPath for systemId using the current system expectedRevision and either markdown for a full write or hunks for an existing document. Use expectedSha256 to check the old hash or set it to null to require a new file.'),
  design_delete_ds_doc: z.strictObject({ ...docWrite, allowDeleteReadme: z.boolean().optional() }).describe('Delete a Markdown docPath from systemId at expectedRevision, optionally verifying its expectedSha256. Deleting README.md requires allowDeleteReadme.'),
  design_upsert_design_system_component: z.strictObject({ ...write, component }).describe('Create or replace a component in systemId at the current system expectedRevision, reusing its id and slug on edits. Supply name, variants and code (TSX for kind react, JavaScript registering a custom element for kind html), with optional css, readme and exportName for a named React export.'),
  design_delete_design_system_component: z.strictObject({ ...write, componentId: idSchema, allowIfUsed: z.boolean().optional() }).describe('Delete componentId and its files from systemId at the current system expectedRevision. Use allowIfUsed to bypass linked-project usage checks when no other system component depends on it.'),
  design_apply_design_system_files: z.strictObject({ ...write, changes: z.array(z.strictObject({
    path: relativePathSchema, expectedHash: hashSchema.nullable().optional(), content: text.nullable(),
  }).or(z.strictObject({ path: relativePathSchema, expectedHash: hashSchema.optional(),
    hunks: z.array(dsTextHunkSchema).min(1).max(50),
  }))).min(1).max(100) }).describe('Apply a validated batch of edits to managed design-system source files using systemId and the current system expectedRevision and an optional expectedHash per system-relative path. Send content to write, content null to delete, or hunks to patch existing text.'),
  design_validate_design_system: z.strictObject(systemId).describe('Check tokens, theme contrast, rule references and components for systemId. Read the issues and current system contentRevision before or after an edit.'),
  design_screenshot_design_system: z.strictObject({ ...systemId, themeId: dsThemeIdSchema.optional(),
    componentId: idSchema.optional(), section: z.enum(['overview', 'tokens', 'components']).optional(),
  }).describe('Capture a PNG for systemId across all themes or one themeId. Choose section overview, tokens or components for a summary, or supply componentId to render one component.'),
  design_archive_design_system: z.strictObject(write).describe('Archive and unregister an unlinked managed design system using systemId and the current system expectedRevision. Keep the returned archiveId to identify the archive.'),
  design_purge_design_system: z.strictObject({ ...systemId, archiveId: slug }).describe('Permanently delete an archived design system using systemId and the archiveId returned by design_archive_design_system. Requires a trusted local owner.'),
};

export type DesignSystemMutation = {
  systemId: string; previousRevision: string; contentRevision: string; systemDigest: string; changedPaths: string[];
};
export interface DsLifecycleOutputs {
  design_create_design_system: Omit<DesignSystemCatalogItem, 'rootPath' | 'gitRoot'> & { contentRevision: string };
  design_manage_design_system_themes: DesignSystemMutation & { themes: z.infer<typeof dsThemesSchema> };
  design_list_ds_docs: { contentRevision: string; docs: z.infer<typeof dsDocMetadataSchema>[] };
  design_get_ds_doc: DesignSystemDocument & { contentRevision: string };
  design_upsert_ds_doc: DesignSystemMutation & { doc: DesignSystemDocument };
  design_delete_ds_doc: DesignSystemMutation;
  design_upsert_design_system_component: DesignSystemMutation & { component: z.infer<typeof componentSchema> };
  design_delete_design_system_component: DesignSystemMutation;
  design_apply_design_system_files: DesignSystemMutation;
  design_validate_design_system: { contentRevision: string; passed: boolean; issues: { code: string; message: string; severity: 'warning' | 'error' }[] };
  design_screenshot_design_system: { themeIds: string[]; contentRevision: string; resource: { id: string; url: string }; mimeType: 'image/png' };
  design_archive_design_system: { systemId: string; archiveId: string; contentRevision: string };
  design_purge_design_system: { systemId: string; archiveId: string; purged: boolean };
}
