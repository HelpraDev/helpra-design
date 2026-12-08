import { z } from 'zod';
import { jsonValueSchema } from './common.js';
import { dsDocSchema, dsUnavailableDocumentSchema } from './design-system-lifecycle.js';
import { dsThemesSchema } from './design-system-themes.js';
import { systemBrowserResultSchema } from './system-browser.schemas.js';

export const readerDocumentSchema = z.object(dsUnavailableDocumentSchema.partial({ unavailable: true }).shape)
  .extend({ markdown: dsDocSchema.shape.markdown.optional(), headings: dsDocSchema.shape.headings.optional() });
export type ReaderDocument = z.infer<typeof readerDocumentSchema>;
export const systemReaderSchema = z.object({
  catalog: systemBrowserResultSchema,
  supplemental: z.object({ themes: dsThemesSchema.optional(), foundation: jsonValueSchema.optional(), tokensCss: z.string().optional() }),
  documents: z.array(readerDocumentSchema),
});
export type SystemReaderBootstrap = z.infer<typeof systemReaderSchema>;
