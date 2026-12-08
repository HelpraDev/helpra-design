import { z } from 'zod';

export const updateStatusPath = '/api/update/status';
export const updateApplyPath = '/api/update/apply';
export const updateModeSchema = z.enum(['self_update', 'kubernetes']);
export type UpdateMode = z.infer<typeof updateModeSchema>;

const versionCore = '(?:0|[1-9][0-9]{0,8})';
export const releaseVersionSchema = z.string().regex(new RegExp(`^${versionCore}\\.${versionCore}\\.${versionCore}$`));
const installedVersionSchema = z.string().min(1).max(64);
const updatePhaseSchema = z.enum(['idle', 'updating', 'failed']);
export const updateStatusSchema = z.strictObject({
  mode: updateModeSchema,
  currentVersion: installedVersionSchema,
  availableVersion: releaseVersionSchema.nullable(),
  phase: updatePhaseSchema,
});
export type UpdateStatus = z.infer<typeof updateStatusSchema>;
export const updateApplyInputSchema = z.strictObject({ version: releaseVersionSchema });
export const updateApplyResultSchema = z.strictObject({ phase: z.literal('updating') });
export type UpdateApplyResult = z.infer<typeof updateApplyResultSchema>;
export const unverifiedUpdateSlot = 'unverified_update_slot';
export const updateSlotConflictDetails = z.strictObject({ reason: z.literal(unverifiedUpdateSlot) });

export function isNewerRelease(candidate: string, current: string): boolean {
  if (!releaseVersionSchema.safeParse(candidate).success) return false;
  const currentCore = current.split(/[+-]/u, 1)[0];
  if (currentCore === undefined || !releaseVersionSchema.safeParse(currentCore).success) return false;
  const installed = currentCore.split('.').map(Number);
  const offered = candidate.split('.').map(Number);
  const difference = offered.map((part, index) => part - (installed[index] ?? 0)).find(value => value !== 0);
  if (difference !== undefined) return difference > 0;
  return current[currentCore.length] === '-';
}
