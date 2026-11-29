import type { z } from 'zod';
import type { publishedCatalogSchema, publicationMetadataSchema } from './publication.schemas.js';
import type { GuideIdentity } from './guide.types.js';
import type { GraphCoverage } from './graph.types.js';
export type CatalogId = 'business' | 'works';
export type PublishedCatalog = z.infer<typeof publishedCatalogSchema>;
export type PublicationMetadata = z.infer<typeof publicationMetadataSchema>;
export type PublicationSource = PublishedCatalog['source'];
export type PublicationFreshness = PublicationMetadata['freshness'];
export interface PublicationStatus {
 schemaVersion: 1; checkedAt: string; lastAttempt: 'ok' | 'pending' | 'error'; errorCode?: string;
 guide: GuideIdentity; storeTreeDigest: string; catalogs: PublishedCatalog[];
}
export interface PublicationReceipt {
 schemaVersion: 1; projectId: string; contentRevision: string; sourceTreeDigest: string; gitCommit?: string;
 topology: { canvases: number; pages: number; artboards: number };
 system: { gitCommit: string; treeDigest: string };
 graph: Omit<GraphCoverage, 'missingDescriptionIds' | 'runtimeVerified'>;
 history: { snapshots: number; files: number; digest: string };
 durable: { reviewDigest: string; localDigest: string; exportsDigest: string };
}
export interface StorePublicationReceipt {
 schemaVersion: 1; repository: 'example-org/design-assets'; branch: 'dev'; gitCommit: string; sourceTreeDigest: string;
 catalogs: Record<CatalogId, PublicationReceipt>; guide: GuideIdentity;
}
