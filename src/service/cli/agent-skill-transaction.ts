import { randomUUID } from 'node:crypto';
import {
  closeSync, fstatSync, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import {
  exclusiveSkillWrite, readSkillFile, sameSkill, sameSkillEntry, skillEntry, UnsafeSkillPath,
  type SkillFile, type SkillLocation, type SkillSnapshot,
} from './agent-skill-paths.js';

type SkillChange = { target: SkillLocation; before?: SkillSnapshot; desired?: Buffer };
type TemporaryFile = { location: SkillLocation; identity?: BigIntStats };
type Replacement = { file: TemporaryFile; snapshot: SkillSnapshot };
type StagedChange = SkillChange & { replacement?: Replacement; applied: boolean };

export class SkillMutationFailed extends Error {
  constructor(
    cause: unknown, readonly retainedPaths: readonly string[], readonly restoreFailed: boolean,
  ) { super('Could not change the skill bundle.', { cause }); }
}

function filename({ directory, name }: SkillLocation): string {
  return directory.filePath(name);
}

function stage(target: SkillLocation, bytes: Buffer, pending: Set<TemporaryFile>): Replacement {
  const location = { directory: target.directory, name: `.helpra-skill-${randomUUID()}.tmp` };
  location.directory.verify();
  const fd = openSync(filename(location), exclusiveSkillWrite, 0o600);
  const file: TemporaryFile = { location };
  pending.add(file);
  try {
    const identity = fstatSync(fd, { bigint: true });
    file.identity = identity;
    if (!identity.isFile()) throw new UnsafeSkillPath();
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    return { file, snapshot: { identity, bytes } };
  } finally { closeSync(fd); }
}

function requireExpected(current: SkillFile | undefined, expected: SkillSnapshot | undefined): void {
  if (expected ? !sameSkill(current, expected) : current) throw new UnsafeSkillPath();
}

function publish(
  target: SkillLocation, before: SkillSnapshot | undefined, replacement: Replacement,
  pending: Set<TemporaryFile>,
): void {
  const { file, snapshot } = replacement;
  requireExpected(readSkillFile(file.location), snapshot);
  requireExpected(readSkillFile(target), before);
  renameSync(filename(file.location), filename(target));
  pending.delete(file);
}

function apply(change: StagedChange, pending: Set<TemporaryFile>): void {
  if (change.replacement) {
    publish(change.target, change.before, change.replacement, pending);
  } else {
    requireExpected(readSkillFile(change.target), change.before);
    unlinkSync(filename(change.target));
  }
  change.applied = true;
}

function restore(change: StagedChange, pending: Set<TemporaryFile>): void {
  const after = change.replacement?.snapshot;
  if (change.before) {
    const restored = stage(change.target, change.before.bytes, pending);
    publish(change.target, after, restored, pending);
  } else {
    const current = readSkillFile(change.target);
    if (!current) return;
    requireExpected(current, after);
    unlinkSync(filename(change.target));
  }
}

function cleanTemporaryFiles(pending: Set<TemporaryFile>): string[] {
  const retained: string[] = [];
  // Only names claimed by this invocation's exclusive opens are candidates.
  // As with publish, portable Node filesystem APIs cannot condition a path
  // mutation on an inode. Check the directory and entry immediately before it.
  for (const { location, identity } of pending) {
    const file = filename(location);
    try {
      location.directory.verify();
      const entry = skillEntry(file);
      if (!entry) continue;
      if (!identity || !entry.isFile() || !sameSkillEntry(entry, identity)) throw new UnsafeSkillPath();
      unlinkSync(file);
    } catch { retained.push(file); }
  }
  return retained;
}

export function changeSkillBundle(changes: readonly SkillChange[], verifyUnchanged: () => void): string[] {
  const pending = new Set<TemporaryFile>();
  const staged: StagedChange[] = [];
  try {
    for (const change of changes) {
      const replacement = change.desired && stage(change.target, change.desired, pending);
      staged.push({ ...change, replacement, applied: false });
    }
    for (const change of staged) apply(change, pending);
    for (const { target, replacement } of staged) {
      requireExpected(readSkillFile(target), replacement?.snapshot);
    }
    verifyUnchanged();
  } catch (error) {
    const incomplete: string[] = [];
    for (const change of staged.toReversed()) {
      if (!change.applied) continue;
      try { restore(change, pending); }
      catch { incomplete.push(filename(change.target)); }
    }
    const retained = [...incomplete, ...cleanTemporaryFiles(pending)];
    if (retained.length) throw new SkillMutationFailed(error, retained, incomplete.length > 0);
    throw error;
  }
  return cleanTemporaryFiles(pending);
}
