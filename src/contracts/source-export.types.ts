import type { z } from 'zod';
import type { getSourceExportSchema, prepareSourceExportSchema, sourceExportResultSchema } from './source-export.schemas.js';

export type PrepareSourceExportInput = z.infer<typeof prepareSourceExportSchema>;
export type GetSourceExportInput = z.infer<typeof getSourceExportSchema>;
export type SourceExportResult = z.infer<typeof sourceExportResultSchema>;
