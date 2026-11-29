import { z } from 'zod';
import { hashSchema, idSchema, relativePathSchema, revisionSchema } from './common.js';

export const contextInputSchema = z.strictObject({
 workingCopyId: idSchema, detail: z.enum(['summary', 'system', 'topology', 'files', 'implementation']).optional(),
 contentRevision: revisionSchema.optional(), artboardId: idSchema.optional(),
 topologyView: z.literal('compact').optional(), navigationArtboardId: idSchema.optional(),
 selector: z.string().trim().min(1).max(512).optional(),
 section: z.strictObject({ startLine: z.number().int().min(1), endLine: z.number().int().min(1) })
  .refine(value => value.endLine >= value.startLine, { path: ['endLine'], message: 'End line must be at or after start line' }).optional(),
 read: z.enum(['refs', 'chunk', 'full']).optional(), paths: z.array(relativePathSchema).max(200).optional(),
 cursor: z.string().max(4096).optional(), limit: z.number().int().min(1).max(200).optional(),
}).superRefine((input, context) => {
 if (input.topologyView && input.detail !== 'topology') context.addIssue({ code: 'custom', path: ['topologyView'], message: 'Compact topology requires topology detail' });
 if (input.navigationArtboardId && (input.detail !== 'topology' || input.cursor)) context.addIssue({ code: 'custom', path: ['navigationArtboardId'], message: 'Navigation selection is available on the initial topology page' });
 if ((input.selector || input.section) && (input.detail !== 'files' || input.paths?.length !== 1 || !input.contentRevision || input.cursor || input.read === 'full')) {
  context.addIssue({ code: 'custom', path: [input.selector ? 'selector' : 'section'], message: 'Choose files detail, one path and a saved revision, without a cursor or full read' });
 }
 if (input.selector && input.section) context.addIssue({ code: 'custom', path: ['section'], message: 'Choose selector or section' });
 const pinned = input.detail === 'implementation' || input.read !== undefined || Boolean(input.selector || input.section);
 if (pinned && !input.contentRevision) context.addIssue({ code: 'custom', path: ['contentRevision'], message: 'Exact saved contentRevision is required' });
 if (input.detail === 'implementation' && !input.artboardId) context.addIssue({ code: 'custom', path: ['artboardId'], message: 'Native artboardId is required' });
 if (input.read && input.detail !== 'files' && input.detail !== 'implementation') context.addIssue({ code: 'custom', path: ['read'], message: 'Source read mode requires files or implementation detail' });
 if (input.detail === 'implementation' && input.read && input.read !== 'refs') context.addIssue({ code: 'custom', path: ['read'], message: 'Implementation detail returns references; read their chunks with files detail' });
 if (input.detail === 'files' && (input.read === 'chunk' || input.read === 'full') && input.paths?.length !== 1) context.addIssue({ code: 'custom', path: ['paths'], message: 'Choose exactly one source path' });
 if (!pinned && input.artboardId) context.addIssue({ code: 'custom', path: ['artboardId'], message: 'Requires implementation or an explicit source read mode' });
 if (!pinned && input.contentRevision && input.detail !== 'topology') context.addIssue({ code: 'custom', path: ['contentRevision'], message: 'Requires topology, implementation or an explicit source read mode' });
}).describe('Read one native artboard with detail:implementation and explicit saved contentRevision; returns declared render identity and verified source/asset refs. Use detail:files with read:chunk for exact bounded bytes or read:full explicitly. Summary/system/default topology retain legacy project-wide behavior. topologyView:compact is verified published navigation metadata with extensions omitted; cursors bind the view.');

export const sourceReferenceSchema = z.strictObject({
 path: relativePathSchema, hash: hashSchema, size: z.number().int().nonnegative(), mimeType: z.string(),
 role: z.enum(['descriptor', 'source', 'asset', 'system', 'token', 'rule']),
 resource: z.strictObject({ id: idSchema, url: z.string() }), uri: z.string(),
});
