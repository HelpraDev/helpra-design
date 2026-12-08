import { MAX_DOCUMENT_BYTES, SNAPSHOT_SKILL_PATH, systemSkillRead, type DesignSystemSkillFields } from '../contracts/design-system-skill.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { decodeDesignSystemText } from './design-system-transaction.js';
import { SNAPSHOT_LEASE_MS } from './snapshot-retention.js';
import { CheckpointRotationDeferred, tryAutomaticSnapshot } from './snapshot-capacity.js';

export async function pinSkillRevision(workspace: WorkspaceService, reader: SnapshotReader, workingCopyId: string): Promise<void> {
  if (!reader.record.available) {
    if (!await tryAutomaticSnapshot(workspace, workingCopyId, reader.record.contentRevision)) {
      throw new CheckpointRotationDeferred('The skill revision is pending a checkpoint');
    }
  } else if (reader.members.has(SNAPSHOT_SKILL_PATH)) {
    if (reader.verifyFile) await reader.verifyFile(SNAPSHOT_SKILL_PATH);
    else await reader.readBytes(SNAPSHOT_SKILL_PATH);
  }
  if (!await workspace.leaseSnapshots?.(workingCopyId, [reader.record.contentRevision], Date.now() + SNAPSHOT_LEASE_MS)) {
    throw new CheckpointRotationDeferred('The skill revision could not be leased');
  }
}

export async function readSnapshotDesignSystemSkill(
  workspace: WorkspaceService, reader: SnapshotReader, workingCopyId: string,
): Promise<DesignSystemSkillFields> {
  const file = reader.members.get(SNAPSHOT_SKILL_PATH);
  if (!file) return {};
  if (file.size <= MAX_DOCUMENT_BYTES) {
    return { skillMarkdown: decodeDesignSystemText(await reader.readBytes(file.path), file.path) };
  }
  try { await pinSkillRevision(workspace, reader, workingCopyId); }
  catch (error) {
    if (!(error instanceof CheckpointRotationDeferred)) throw error;
    return { skillDiagnostic: { code: 'skill_checkpoint_unavailable', actualBytes: file.size, limitBytes: MAX_DOCUMENT_BYTES } };
  }
  return { skillDiagnostic: {
    code: 'skill_size_limit', actualBytes: file.size, limitBytes: MAX_DOCUMENT_BYTES,
    read: systemSkillRead(workingCopyId, reader.record.contentRevision),
  } };
}
