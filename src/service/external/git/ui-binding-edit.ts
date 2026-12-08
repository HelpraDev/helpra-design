import { isDeepStrictEqual } from 'node:util';
import { withSystemReservation } from '../../../project/design-system-reservations.js';
import { editDesignSystem, parseSystemJson, readDesignSystem } from '../../../project/design-system-transaction.js';
import { hashBytes, jsonText } from '../../../project/paths.js';
import { membersDigest } from '../../../publication/digests.js';
import { integrationConflict } from '../integrations/protocol.js';
import type { UiBindingEdit } from './auto-sync-protocol.js';
import type { PreparedLibrary, SystemUiLibraries } from './ui-library.js';

function withRegistration<T>({ workspace }: SystemUiLibraries, systemId: string, run: () => Promise<T>) {
  const owner = workspace.designSystemRegistrationOwner(systemId);
  return withSystemReservation(workspace.workspaceRoot, systemId, run, owner);
}

export async function recoverUiBindingEdit(libraries: SystemUiLibraries, systemId: string) {
  if (!await libraries.store.integration({ action: 'readUiEdit', systemId })) return;
  await withRegistration(libraries, systemId, () => applyUiBindingEdit(libraries, systemId));
}

async function applyUiBindingEdit(libraries: SystemUiLibraries, systemId: string, prepared?: PreparedLibrary) {
  const { workspace, store } = libraries;
  const record = await store.integration({ action: 'readUiEdit', systemId });
  if (!record) return;
  const { committed, ...receipt } = record;
  const clear = (completed: boolean) => libraries.withCache(() => store.integration({ action: 'clearUiEdit', receipt, committed: completed }));
  if (!receipt.registration) throw integrationConflict();
  if (workspace.designSystemRegistration(systemId)?.identity !== receipt.registration) {
    if (committed || !await clear(false)) throw integrationConflict();
    return;
  }

  const previous = parseSystemJson(receipt.previousDescriptor);
  const next = parseSystemJson(receipt.descriptor);
  const write = async (live: Awaited<ReturnType<typeof readDesignSystem>>, before: typeof previous, after: typeof next, text: string) => {
    const exact = isDeepStrictEqual(live.system, before);
    await editDesignSystem(workspace, { systemId, expectedRevision: live.revision }, async files => {
      files.set('system.json', exact ? text : jsonText({ ...live.system, uiLibrary: after.uiLibrary }));
    });
  };
  const live = await readDesignSystem(workspace, systemId);
  const written = isDeepStrictEqual(live.system.uiLibrary, next.uiLibrary);
  if (!written) {
    if (committed || !isDeepStrictEqual(live.system.uiLibrary, previous.uiLibrary)) throw integrationConflict();
    await write(live, previous, next, receipt.descriptor);
  }
  if (!committed && !await libraries.withCache(() => store.integration({ action: 'finishUiEdit', receipt }))) {
    if (!isDeepStrictEqual(previous.uiLibrary, next.uiLibrary)) {
      const current = await readDesignSystem(workspace, systemId);
      if (!isDeepStrictEqual(current.system.uiLibrary, next.uiLibrary)) throw integrationConflict();
      await write(current, next, previous, receipt.previousDescriptor);
    }
    await clear(false);
    throw integrationConflict();
  }
  const reference = prepared?.reference ?? next.uiLibrary;
  await libraries.activate(systemId, { initialized: false, reference, registration: prepared?.registration,
    oid: receipt.oid ?? receipt.binding.binding?.oid ?? undefined });
  await clear(true);
}

export function editUiBinding(libraries: SystemUiLibraries, systemId: string, expectedVersion: number, prepared: PreparedLibrary) {
  return withRegistration(libraries, systemId, async () => {
    const current = await readDesignSystem(libraries.workspace, systemId);
    const registration = libraries.workspace.designSystemRegistration(systemId)?.identity;
    const previousDescriptor = await current.text('system.json');
    if (!previousDescriptor || !registration) throw integrationConflict();
    const sameRepo = prepared.reference?.kind === 'in_same_repo';
    const descriptor = jsonText({ ...current.system, uiLibrary: prepared.reference });
    const member = { path: 'system.json', hash: hashBytes(descriptor), size: Buffer.byteLength(descriptor) };
    const receipt: UiBindingEdit = {
      binding: { action: 'setUiBinding', systemId, expectedVersion, localPath: prepared.localPath ?? null, sameRepo,
        explicitNone: !prepared.reference, binding: prepared.binding ?? null, profileVersion: prepared.profileVersion },
      before: current.revision, after: membersDigest([...current.members.values()].map(file => file.path === member.path ? member : file)),
      previousDescriptor, descriptor, oid: sameRepo ? prepared.oid ?? null : null,
      exclusions: [current.system.uiLibrary, prepared.reference].flatMap(ref => ref?.kind === 'in_same_repo' ? [ref.subdir] : []),
      registration,
    };
    if (!await libraries.withCache(() => libraries.store.integration({ action: 'prepareUiEdit', receipt }))) throw integrationConflict();
    await applyUiBindingEdit(libraries, systemId, prepared);
  });
}
