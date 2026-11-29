import type { z } from 'zod';
import type { publicationPublishInputSchema, publicationPublishJobSchema, publicationPublishResultSchema } from './publication-publish.schemas.js';

export type PublicationPublishInput = z.infer<typeof publicationPublishInputSchema>;
export type PublicationPublishJob = z.infer<typeof publicationPublishJobSchema>;
export type PublicationPublishResult = z.infer<typeof publicationPublishResultSchema>;
