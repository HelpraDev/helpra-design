import { z } from 'zod';
import { relativePathSchema } from './common.schemas.js';
import { sharedPackageIdSchema } from './project-component-dirs.js';

export const uiPackageNameSchema = z.string().max(214).regex(/^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/u);
export const uiLibrarySubdirSchema = z.string().max(512).refine(value => !value ||
  relativePathSchema.safeParse(value).success && !/[%\p{Cc}]/u.test(value) &&
  value.split('/').every(part => part === part.trim() && !['.git', '.system', 'node_modules'].includes(part.toLowerCase())));

const reference = { sourceId: sharedPackageIdSchema, required: z.boolean().optional() };
export const systemUiLibraryRefSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...reference, kind: z.literal('in_same_repo'), subdir: uiLibrarySubdirSchema.refine(Boolean), packageName: uiPackageNameSchema }),
  z.strictObject({ ...reference, kind: z.literal('git_ui_package'), packageName: uiPackageNameSchema }),
  z.strictObject({ ...reference, kind: z.literal('local'), managed: z.boolean(), packageName: uiPackageNameSchema.optional() }),
  z.strictObject({ ...reference, kind: z.literal('shared_package'), packageName: uiPackageNameSchema.optional() }),
]);
export type SystemUiLibraryRef = z.infer<typeof systemUiLibraryRefSchema>;

export const requiresSameRepoUi = (ref?: SystemUiLibraryRef) => ref?.kind === 'in_same_repo' && ref.required === true;

export const defaultUiLibraryId = 'helpra-ui';
export const defaultUiPackageName = '@helpra/ui';
export const defaultUiLibrarySubdir = 'ui';
export const uiLibraryErrors = {
  localForbidden: 'LOCAL_UI_LIBRARY_FORBIDDEN_IN_EXTERNAL',
  required: 'UI_LIBRARY_REQUIRED',
  mismatch: 'UI_LIBRARY_PACKAGE_MISMATCH',
  unlinkRequired: 'UI_LIBRARY_REQUIRED_CANNOT_UNLINK',
  invalidSubdir: 'INVALID_SUBDIR',
  symlinkEscape: 'SYMLINK_ESCAPE_DENIED',
} as const;

export const gitUiLibraryDescriptorConflict = {
  code: 'git_ui_library_descriptor_conflict',
  message: 'Restore the UI library reference from the pending Git creation, then reconcile it again.',
} as const;

export const systemGitUnlinkErrors = {
  required: { code: uiLibraryErrors.unlinkRequired,
    message: 'Replace the required UI library before unlinking Git. Restore the design system folder first if it is unavailable.' },
  unverified: { code: uiLibraryErrors.unlinkRequired,
    message: 'Restore the design system folder and retry. Its UI library dependency could not be verified.' },
} as const;

export const uiLibraryInspectionSchema = z.strictObject({
  remoteOid: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u).nullable(),
  packageState: z.enum(['valid', 'missing', 'invalid']),
});
export type UiLibraryInspection = z.infer<typeof uiLibraryInspectionSchema>;

export const inspectSystemSourceResponseSchema = z.strictObject({
  isEmpty: z.boolean(),
  destination: uiLibraryInspectionSchema.optional(),
  systemName: z.string().optional(),
  uiLibraryRequirement: z.strictObject({
    required: z.boolean(), alreadyResolved: z.boolean(), sourceId: sharedPackageIdSchema.optional(),
    packageName: uiPackageNameSchema.optional(), suggestedMode: z.enum(['in_same_repo', 'git_ui_package', 'local']),
    inSameRepoSubdir: uiLibrarySubdirSchema.nullable().optional(),
  }),
});
export type InspectSystemSourceResponse = z.infer<typeof inspectSystemSourceResponseSchema>;
export const systemsPath = '/api/systems';
export const uiLibraryPath = (id: string) => systemsPath + '/' + encodeURIComponent(id) + '/ui-library';
