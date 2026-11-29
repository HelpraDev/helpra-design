import { z } from 'zod';
import { hashSchema, idSchema, relativePathSchema, revisionSchema } from './common.js';
import { dsHexColorSchema, dsTokenNameSchema } from './design-system-tokens.js';
import type { DesignSystemCatalogItem } from './project.js';
import { dsDocPathSchema, dsImportSpecifierSchema, dsThemeIdSchema, dsThemeSchema, dsThemesSchema } from './design-system-themes.js';
import { componentSchema } from './system.schemas.js';

const slug = relativePathSchema.pipe(z.string().max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));
const name = z.string().trim().min(1).max(200);
const systemId = { systemId: idSchema };
const write = { ...systemId, expectedRevision: revisionSchema };
const text = z.string().max(256 * 1024);
const doc = { ...systemId, docPath: dsDocPathSchema };
const docWrite = { ...write, docPath: dsDocPathSchema, expectedSha256: hashSchema.nullable().optional() };

export const dsTextHunkSchema = z.strictObject({
  oldText: text.min(1), newText: text, replaceAll: z.boolean().optional(),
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
export const dsOverviewSchema = z.strictObject({
  contentRevision: revisionSchema,
  docs: z.array(dsDocSchema),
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
    themes: dsThemesSchema.optional(), seedFonts: z.boolean().optional(), importSpecifier: dsImportSpecifierSchema.optional(),
  }).describe('Create a design system in managed storage using a preset and two or more themes.'),
  design_manage_design_system_themes: z.discriminatedUnion('action', [
    z.strictObject({ ...write, action: z.literal('add'), theme: dsThemeSchema, fromThemeId: dsThemeIdSchema,
      patches: z.array(z.strictObject({ name: dsTokenNameSchema, value: dsHexColorSchema })).max(100).optional() }),
    z.strictObject({ ...write, ...theme, action: z.literal('update'), label: dsThemeSchema.shape.label.optional(),
      colorScheme: dsThemeSchema.shape.colorScheme.optional() }),
    z.strictObject({ ...write, ...theme, action: z.literal('set_default') }),
    z.strictObject({ ...write, action: z.literal('reorder'), themeIds: z.array(dsThemeIdSchema).min(2).max(64) }),
    z.strictObject({ ...write, ...theme, action: z.literal('remove'), forceDetach: z.boolean().optional() }),
  ]),
  design_list_ds_docs: z.strictObject(systemId).describe('List design-system overview Markdown documents and their hashes in display order.'),
  design_get_ds_doc: z.strictObject(doc).describe('Read one complete Markdown document and its headings.'),
  design_upsert_ds_doc: z.union([
    z.strictObject({ ...docWrite, markdown: text, order: z.number().int().min(0).max(1000).optional() }),
    z.strictObject({ ...docWrite, hunks: z.array(dsTextHunkSchema).min(1).max(50), order: z.number().int().min(0).max(1000).optional() }),
  ]).describe('Create or update a Markdown document using a full replacement or text hunks and CAS.'),
  design_delete_ds_doc: z.strictObject({ ...docWrite, allowDeleteReadme: z.boolean().optional() }),
  design_upsert_design_system_component: z.strictObject({ ...write, component }),
  design_delete_design_system_component: z.strictObject({ ...write, componentId: idSchema, allowIfUsed: z.boolean().optional() }),
  design_apply_design_system_files: z.strictObject({ ...write, changes: z.array(z.strictObject({
    path: relativePathSchema, expectedHash: hashSchema.nullable().optional(), content: text.nullable(),
  }).or(z.strictObject({ path: relativePathSchema, expectedHash: hashSchema.optional(),
    hunks: z.array(dsTextHunkSchema).min(1).max(50),
  }))).min(1).max(100) }),
  design_validate_design_system: z.strictObject(systemId),
  design_screenshot_design_system: z.strictObject({ ...systemId, themeId: dsThemeIdSchema.optional(),
    componentId: idSchema.optional(), section: z.enum(['overview', 'tokens', 'components']).optional(),
  }),
  design_archive_design_system: z.strictObject(write),
  design_purge_design_system: z.strictObject({ ...systemId, archiveId: slug }),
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
