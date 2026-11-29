import type { z } from 'zod';
import type { publicationStatusInputSchema, publicationStatusResultSchema } from './publication-status.schemas.js';

export type PublicationStatusInput = z.infer<typeof publicationStatusInputSchema>;
export type PublicationStatusResult = z.infer<typeof publicationStatusResultSchema>;
