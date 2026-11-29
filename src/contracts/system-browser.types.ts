import type { z } from 'zod';
import type { systemBrowserInputSchema, systemBrowserResultSchema, systemBrowserCatalogSchema, systemBrowserFileSchema, systemBrowserPreviewSchema } from './system-browser.schemas.js';
export type SystemBrowserInput = z.infer<typeof systemBrowserInputSchema>;
export type SystemBrowserResult = z.infer<typeof systemBrowserResultSchema>;
export type SystemBrowserCatalog = z.infer<typeof systemBrowserCatalogSchema>;
export type SystemBrowserFile = z.infer<typeof systemBrowserFileSchema>;
export type SystemBrowserPreview = z.infer<typeof systemBrowserPreviewSchema>;
