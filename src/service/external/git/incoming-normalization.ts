import { isDeepStrictEqual } from 'node:util';
import type { SnapshotReader } from '../../../contracts/project-read.types.js';
import { designLockSchema, manifestSchema } from '../../../contracts/project.js';
import { hashBytes, jsonText } from '../../../project/paths.js';
import { importBaselineEntry, projectManifestFile, type ImportBaseline, type ImportChoices, type ImportEntry, type ImportFields } from './import-baseline.js';

const json = (bytes: Uint8Array): unknown => JSON.parse(Buffer.from(bytes).toString('utf8'));

export function importFields(path: ImportEntry['path'], previous: Uint8Array, local: Uint8Array): ImportFields {
  const before = readImportChoices(path, previous);
  const saved = readImportChoices(path, local);
  const changed = changedImportChoices(before, saved);
  // A legacy manifest pair comes from Git import, whose Studio name is required.
  return path === projectManifestFile ? ['name', ...changed.filter(field => field !== 'name')] : changed;
}

export function readImportChoices(path: ImportEntry['path'], bytes: Uint8Array): ImportChoices {
  if (path === projectManifestFile) {
    const { name, designSystemRef } = manifestSchema.parse(json(bytes));
    return { name, designSystemRef: designSystemRef ?? null };
  }
  const { designSystem } = designLockSchema.parse(json(bytes));
  return { designSystem: designSystem ?? null };
}

export function changedImportChoices(before: ImportChoices, after: ImportChoices): ImportFields {
  const fields: ImportFields = ['name', 'designSystemRef', 'designSystem'];
  return fields.filter(field => !isDeepStrictEqual(before[field], after[field]));
}

export function pickImportChoices(fields: ImportFields, choices: ImportChoices): ImportChoices {
  return {
    ...(fields.includes('name') ? { name: choices.name } : {}),
    ...(fields.includes('designSystemRef') ? { designSystemRef: choices.designSystemRef } : {}),
    ...(fields.includes('designSystem') ? { designSystem: choices.designSystem } : {}),
  };
}

export function savedImportChoices(fields: ImportFields, selected: ImportChoices, current: ImportChoices) {
  const pending = changedImportChoices(selected, current).filter(field => fields.includes(field));
  return pending.length ? pickImportChoices(pending, selected) : undefined;
}

function normalize(file: ImportEntry['path'], incoming: Uint8Array, choices: ImportChoices): Uint8Array {
  if (file === projectManifestFile) {
    const upstream = manifestSchema.parse(json(incoming));
    const next = jsonText({
      ...upstream,
      name: choices.name ?? upstream.name,
      designSystemRef: choices.designSystemRef === undefined ? upstream.designSystemRef : choices.designSystemRef ?? undefined,
    });
    return next === jsonText(upstream) ? incoming : Buffer.from(next);
  }
  const upstream = designLockSchema.parse(json(incoming));
  if (choices.designSystem === undefined || isDeepStrictEqual(upstream.designSystem, choices.designSystem ?? undefined)) return incoming;
  return Buffer.from(jsonText({ ...upstream, designSystem: choices.designSystem ?? undefined }));
}

export function normalizeIncomingProject(local: SnapshotReader, baseline: ImportBaseline) {
  const entries = new Map(baseline.map(entry => [entry.path, entry]));
  const nextBaseline: ImportBaseline = [];
  return { baseline: nextBaseline, async file(path: string, incoming: Uint8Array): Promise<Uint8Array> {
    if (path !== projectManifestFile && path !== 'design.lock.json') return incoming;
    const entry = entries.get(path);
    if (!entry?.fields) return incoming;
    const saved = await local.readBytes(path);
    const bytes = !entry.choices && hashBytes(incoming) === entry.remoteHash ? saved
      : normalize(path, incoming, { ...pickImportChoices(entry.fields, readImportChoices(path, saved)), ...entry.choices });
    const next = importBaselineEntry(path, incoming, bytes, entry.fields);
    if (next.fields?.length || next.remoteHash !== next.localHash) nextBaseline.push(next);
    return bytes;
  } };
}
