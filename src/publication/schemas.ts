import { z } from 'zod';
import { revisionSchema, idSchema } from '../contracts/common.js';
import { guideIdentitySchema, publishedCatalogSchema } from '../contracts/publication.schemas.js';
import { NATIVE_CATALOGS } from './store.constants.js';
export const gitCommitSchema = z.string().regex(/^[a-f0-9]{40}$/);
export const publicationStatusSchema = z.strictObject({ schemaVersion: z.literal(1), checkedAt: z.iso.datetime(), lastAttempt: z.enum(['ok', 'pending', 'error']), errorCode: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(), guide: guideIdentitySchema, storeTreeDigest: revisionSchema, catalogs: z.array(publishedCatalogSchema).length(2) }).superRefine((value, context) => {
 const commits = new Set(value.catalogs.map(item => item.source.gitCommit)), served = new Set(value.catalogs.map(item => item.servedAt)), observed = new Set(value.catalogs.map(item => item.observedRevision));
 if (new Set(value.catalogs.map(item => item.catalogId)).size !== 2 || commits.size !== 1 || served.size !== 1 || observed.size !== 1 || value.guide.version !== `git:${value.catalogs[0]?.source.gitCommit}` || value.catalogs.some(item => item.projectId !== NATIVE_CATALOGS[item.catalogId].projectId)) context.addIssue({ code: 'custom', message: 'Publication must describe one complete shared Git generation' });
});
export const projectsSchema = z.strictObject({ schemaVersion: z.literal(1), projects: z.array(z.strictObject({ catalogId: z.enum(['business', 'works']), rootPath: z.string().min(1), projectId: idSchema })).length(2) }).refine(value => new Set(value.projects.map(item => item.catalogId)).size === 2 && value.projects.every(item => item.projectId === NATIVE_CATALOGS[item.catalogId].projectId), 'The exact two native catalog identities are required');
