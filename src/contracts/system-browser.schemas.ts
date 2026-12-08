import { dsThemeIdSchema } from './design-system-themes.js';
import { z } from 'zod';
import { hashSchema, idSchema, jsonValueSchema, relativePathSchema, revisionSchema } from './common.js';
const resourceSchema = z.strictObject({ id: idSchema, url: z.string() });
export const systemBrowserFileSchema = z.strictObject({ path: relativePathSchema, hash: hashSchema, size: z.number().int().nonnegative(), mimeType: z.string(), text: z.boolean() });
export const systemBrowserPreviewSchema = z.strictObject({ id: z.string().min(1).max(512), path: relativePathSchema, name: z.string().max(200), group: z.string().max(200).optional(), summary: z.string().max(2000).optional(), listed: z.boolean(), width: z.number().int().min(1).max(2048), height: z.number().int().min(1).max(4096) });
const documentSchema = z.strictObject({ path: relativePathSchema, hash: hashSchema, data: jsonValueSchema });
export const systemBrowserCatalogSchema = z.strictObject({ kind: z.literal('catalog'), manifest: documentSchema.nullable(), tokens: documentSchema.nullable(), files: z.array(systemBrowserFileSchema).max(2048), previews: z.array(systemBrowserPreviewSchema).max(2048) });
export const systemBrowserInputSchema = z.strictObject({ workingCopyId: idSchema, contentRevision: revisionSchema.optional(), browser: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('catalog') }), z.strictObject({ kind: z.literal('file'), path: relativePathSchema }), z.strictObject({ kind: z.literal('preview'), previewId: z.string().min(1).max(512), theme: dsThemeIdSchema })]) });
export const getSystemInputSchema = systemBrowserInputSchema.extend({
  browser: systemBrowserInputSchema.shape.browser.optional(),
  detail: z.enum(['metadata', 'full', 'skill']).optional().describe('MCP defaults to metadata. Full returns compiled tokens and CSS. Skill returns only a bounded SKILL.md page at an exact saved contentRevision. HTTP/CLI default to full.'),
  cursor: z.string().min(1).max(4096).optional().describe('Pass nextCursor from the previous skill page with the same workingCopyId, contentRevision and detail:skill.'),
});
export const systemBrowserResultSchema = z.strictObject({ projectId: idSchema, workingCopyId: idSchema, contentRevision: revisionSchema, systemDigest: hashSchema, browser: z.discriminatedUnion('kind', [systemBrowserCatalogSchema, z.strictObject({ kind: z.literal('file'), file: systemBrowserFileSchema, text: z.string().optional(), resource: resourceSchema }), z.strictObject({ kind: z.literal('preview'), preview: systemBrowserPreviewSchema.extend({ theme: dsThemeIdSchema, url: z.string().url() }) })]) });

export const systemCatalogInputSchema = systemBrowserInputSchema.omit({ browser: true }).extend({
 view: z.enum(['summary', 'full']).default('summary'),
}).describe('Read design system catalog metadata. Use full for canonical token data, preview metadata and the saved file inventory.');
