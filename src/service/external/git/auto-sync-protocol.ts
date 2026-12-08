import { z } from 'zod';
import { gitStatusEventSchema } from '../../../contracts/external-editor-events.js';
import { idSchema, revisionSchema } from '../../../contracts/common.schemas.js';
import { gitAutoSyncViewSchema, gitOidSchema, gitSourceSchema } from '../../../contracts/external-integrations.js';
import { sharedPackageIdSchema } from '../../../contracts/project-component-dirs.js';
import { uiLibrarySubdirSchema, uiPackageNameSchema } from '../../../contracts/system-ui-library.js';

import { seedReservationCommands, seedReservationResults } from './seed-reservation-schema.js';

export const targetKind = z.enum(['project', 'system', 'ui']);
const target = { kind: targetKind, targetId: idSchema, version: z.number().int().positive() };
const oid = gitOidSchema.nullable();
const timestamp = z.number().int().nonnegative();
export const gitAutoTargetSchema = gitSourceSchema.extend({
  ...target, oid, previousOid: oid, busy: z.boolean(), nextRetryAt: timestamp.nullable(),
});
export type GitAutoTarget = z.infer<typeof gitAutoTargetSchema>;

export const uiBindingSchema = gitSourceSchema.extend({
  systemId: idSchema, sourceId: sharedPackageIdSchema, packageName: uiPackageNameSchema,
  version: target.version, oid, previousOid: oid,
});
export type UiBinding = z.infer<typeof uiBindingSchema>;

const systemIncoming = z.strictObject({
  systemId: idSchema, version: target.version, oldOid: gitOidSchema, oid: gitOidSchema,
  baseRevision: revisionSchema, nextRevision: revisionSchema, uiCachedOid: oid, uiRequiresGitRepo: z.boolean().optional(),
  uiDependencyRegistration: revisionSchema.optional(), uiExclusions: z.array(uiLibrarySubdirSchema),
});
export type SystemIncoming = z.infer<typeof systemIncoming>;

const previewPin = gitSourceSchema.extend({
  systemId: idSchema, sourceId: sharedPackageIdSchema, oid: gitOidSchema, sameRepo: z.boolean(), expiresAt: timestamp,
});
export type UiPreviewPin = z.infer<typeof previewPin>;

const setUiBinding = z.strictObject({ action: z.literal('setUiBinding'), systemId: idSchema,
  expectedVersion: z.number().int().nonnegative(), localPath: z.string().nullable(), sameRepo: z.boolean().optional(), explicitNone: z.boolean().optional(),
  binding: uiBindingSchema.omit({ systemId: true, version: true, previousOid: true }).nullable(), profileVersion: target.version.optional(),
});
export const uiBindingEditSchema = z.strictObject({
  binding: setUiBinding, before: revisionSchema, after: revisionSchema, previousDescriptor: z.string(),
  descriptor: z.string(), oid, exclusions: z.array(uiLibrarySubdirSchema), registration: revisionSchema.optional(),
});
export type UiBindingEdit = z.infer<typeof uiBindingEditSchema>;

export const syncCommands = {
  ...seedReservationCommands,
  updateAutoSync: z.strictObject({ action: z.literal('updateAutoSync'), ...target, oldOid: oid, checkedAt: timestamp,
    outcome: z.enum(['unchanged', 'synced', 'error', 'conflict', 'reset']), errorCode: z.string().nullable(), oid: oid.optional() }),
  readIncomingBaseline: z.strictObject({ action: z.literal('readIncomingBaseline'), ...target }),
  advanceAutoSource: z.strictObject({ action: z.literal('advanceAutoSource'), ...target, oldOid: gitOidSchema,
    oid: gitOidSchema, revision: revisionSchema }),
  readAutoSync: z.strictObject({ action: z.literal('readAutoSync'), kind: targetKind, targetId: idSchema }),
  reserveSystem: z.strictObject({ action: z.literal('reserveSystem'), systemId: idSchema, owner: z.uuid(), destination: z.string(),
    managedCreator: z.uuid().optional() }),
  checkSystemReservation: z.strictObject({ action: z.literal('checkSystemReservation'), systemId: idSchema, owner: z.uuid(), destination: z.string() }),
  hasSystemReservation: z.strictObject({ action: z.literal('hasSystemReservation'), systemId: idSchema }),
  listManagedSystemReservations: z.strictObject({ action: z.literal('listManagedSystemReservations') }),
  releaseSystem: z.strictObject({ action: z.literal('releaseSystem'), systemId: idSchema, owner: z.uuid() }),
  readAutoSyncStatus: z.strictObject({ action: z.literal('readAutoSyncStatus'), kind: targetKind, targetId: idSchema }),
  listAutoSyncStatuses: z.strictObject({ action: z.literal('listAutoSyncStatuses') }),
  listAutoSync: z.strictObject({ action: z.literal('listAutoSync') }),
  readAutoSyncBusy: gitSourceSchema.pick({ profileId: true, repositoryId: true, repositoryPath: true, branch: true }).extend({
    action: z.literal('readAutoSyncBusy'),
  }),
  readUiBinding: z.strictObject({ action: z.literal('readUiBinding'), systemId: idSchema }),
  listPendingUiCaches: z.strictObject({ action: z.literal('listPendingUiCaches') }),
  listUiCacheReferences: z.strictObject({ action: z.literal('listUiCacheReferences'), ...gitSourceSchema.omit({ repositoryId: true }).shape,
    sameRepo: z.boolean(), now: timestamp }),
  readUiVersion: z.strictObject({ action: z.literal('readUiVersion'), systemId: idSchema }),
  setUiBinding,
  readUiEdit: z.strictObject({ action: z.literal('readUiEdit'), systemId: idSchema }),
  listUiEdits: z.strictObject({ action: z.literal('listUiEdits') }),
  prepareUiEdit: z.strictObject({ action: z.literal('prepareUiEdit'), receipt: uiBindingEditSchema }),
  finishUiEdit: z.strictObject({ action: z.literal('finishUiEdit'), receipt: uiBindingEditSchema }),
  clearUiEdit: z.strictObject({ action: z.literal('clearUiEdit'), receipt: uiBindingEditSchema, committed: z.boolean() }),
  pinUiPreview: z.strictObject({ action: z.literal('pinUiPreview'), ...previewPin.shape }),
  listUiPreviewPins: z.strictObject({ action: z.literal('listUiPreviewPins') }),
  removeExpiredUiPreviewPins: z.strictObject({ action: z.literal('removeExpiredUiPreviewPins'), now: timestamp }),
  readSystemIncoming: z.strictObject({ action: z.literal('readSystemIncoming'), systemId: idSchema }),
  prepareSystemIncoming: z.strictObject({ action: z.literal('prepareSystemIncoming'), ...systemIncoming.shape, baseline: revisionSchema.nullable() }),
  finishSystemIncoming: z.strictObject({ action: z.literal('finishSystemIncoming'), ...systemIncoming.shape }),
  discardSystemIncoming: z.strictObject({ action: z.literal('discardSystemIncoming'), systemId: idSchema, oid: gitOidSchema }),
  completeSystemIncoming: z.strictObject({ action: z.literal('completeSystemIncoming'), systemId: idSchema, oid: gitOidSchema }),
  listUiExclusions: z.strictObject({ action: z.literal('listUiExclusions'), systemId: idSchema }),
  trackUiExclusions: z.strictObject({ action: z.literal('trackUiExclusions'), systemId: idSchema, subdirs: z.array(uiLibrarySubdirSchema) }),
  advanceUiCache: z.strictObject({ action: z.literal('advanceUiCache'), systemId: idSchema, version: target.version, oldOid: oid, oid: gitOidSchema }),
  readSystemUiCache: z.strictObject({ action: z.literal('readSystemUiCache'), systemId: idSchema }),
};

export const syncResults = {
  ...seedReservationResults,
  checkSystemReservation: z.boolean(), hasSystemReservation: z.boolean(),
  listManagedSystemReservations: z.array(z.strictObject({ systemId: idSchema, owner: z.uuid(), destination: z.string(), managedCreator: z.uuid() })),
  readAutoSyncStatus: gitStatusEventSchema,
  listAutoSyncStatuses: z.array(gitStatusEventSchema),
  reserveSystem: z.boolean(), releaseSystem: z.boolean(),
  updateAutoSync: z.boolean(), readAutoSync: gitAutoSyncViewSchema.nullable(), listAutoSync: z.array(gitAutoTargetSchema), readAutoSyncBusy: z.boolean(),
  advanceAutoSource: z.boolean(), readIncomingBaseline: z.object({ revision: revisionSchema.nullable(), workingCopyId: idSchema.nullable(), busy: z.boolean() }).nullable(),
  listUiCacheReferences: z.array(gitOidSchema),
  listPendingUiCaches: z.array(gitSourceSchema.extend({ oid: gitOidSchema, sameRepo: z.boolean() })),
  readUiBinding: uiBindingSchema.nullable(),
  readUiVersion: z.strictObject({ version: z.number().int().nonnegative(), localPath: z.string().nullable(), explicitNone: z.boolean() }),
  pinUiPreview: z.boolean(), listUiPreviewPins: z.array(previewPin), removeExpiredUiPreviewPins: z.boolean(),
  readSystemIncoming: systemIncoming.extend({ committed: z.boolean() }).nullable(), prepareSystemIncoming: z.boolean(), finishSystemIncoming: z.boolean(),
  discardSystemIncoming: z.boolean(), completeSystemIncoming: z.boolean(), listUiExclusions: z.array(uiLibrarySubdirSchema), trackUiExclusions: z.boolean(), advanceUiCache: z.boolean(),
  setUiBinding: z.boolean(), readUiEdit: uiBindingEditSchema.extend({ committed: z.boolean() }).nullable(),
  listUiEdits: z.array(idSchema), prepareUiEdit: z.boolean(), finishUiEdit: z.boolean(), clearUiEdit: z.boolean(),
  readSystemUiCache: z.strictObject({ oid, previousOid: oid }).nullable(),
};
