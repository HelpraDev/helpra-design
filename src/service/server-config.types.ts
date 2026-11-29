import type { CatalogId } from '../contracts/publication.types.js';
import type { ExportSpaceConfig } from '../source-export/space.js';
export interface ServerProject { catalogId: CatalogId; rootPath: string; projectId: string }
export interface ServerConfiguration {
 storeRoot: string;
 bindHost: string;
 controlOrigin: string;
 previewOrigin: string;
 publicationFile: string;
 projects: ServerProject[];
 sourceExport?: ExportSpaceConfig;
 publish?: { requestDirectory: string; resultDirectory: string; identityDirectory: string; reservationDirectory: string; statusOrigin: string };
}
