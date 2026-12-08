import { z } from 'zod';
import { idSchema, revisionSchema } from './common.js';
import type { SourceChunk } from './context-read.types.js';

export const DESIGN_SYSTEM_SKILL_PATH = 'SKILL.md';
export const SNAPSHOT_SKILL_PATH = `design-system/${DESIGN_SYSTEM_SKILL_PATH}` as const;
export const MAX_DOCUMENT_BYTES = 256 * 1024;

const revisionArguments = z.strictObject({ workingCopyId: idSchema, contentRevision: revisionSchema, detail: z.literal('skill') });
export const systemSkillReadSchema = z.strictObject({
  tool: z.literal('design_get_design_system'),
  arguments: revisionArguments,
});
const size = { actualBytes: z.number().int().nonnegative(), limitBytes: z.number().int().positive() };
export const designSystemSkillFieldsSchema = z.object({
  skillMarkdown: z.string().optional(),
  skillDiagnostic: z.discriminatedUnion('code', [
    z.strictObject({ code: z.literal('skill_size_limit'), ...size, read: systemSkillReadSchema }),
    z.strictObject({ code: z.literal('skill_legacy_response_limit'), ...size, read: systemSkillReadSchema }),
    z.strictObject({ code: z.literal('skill_checkpoint_unavailable'), ...size, read: z.never().optional() }),
  ]).optional(),
});
export type DesignSystemSkillFields = z.infer<typeof designSystemSkillFieldsSchema>;
export type SystemSkillRead = z.infer<typeof systemSkillReadSchema>;
export interface SystemSkillPage {
  view: 'skill';
  workingCopyId: string;
  contentRevision: string;
  chunk?: SourceChunk;
  nextCursor?: string;
}
export function systemSkillRead(workingCopyId: string, contentRevision: string): SystemSkillRead {
  return { tool: 'design_get_design_system', arguments: { workingCopyId, contentRevision, detail: 'skill' } };
}
