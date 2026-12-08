import { DesignError } from '../contracts/common.js';
import { SNAPSHOT_SKILL_PATH, type SystemSkillPage } from '../contracts/design-system-skill.js';
import type { OperationInput } from '../contracts/operations.js';
import { manifestSchema } from '../contracts/project.js';
import { hashBytes } from '../project/paths.js';
import { readDescriptor } from '../project/snapshot-topology.js';
import type { ProjectWorkspace } from '../project/workspace.js';
import { readSourcePage } from './context-source.js';

export async function readSystemSkillPage(workspace: ProjectWorkspace, input: OperationInput<'design_get_design_system'>): Promise<SystemSkillPage> {
 const { workingCopyId, contentRevision, cursor } = input;
 if (!contentRevision) throw new DesignError('invalid_input', 'Skill pages require an exact saved contentRevision');
 const scope = hashBytes(JSON.stringify(['design-system-skill', workingCopyId, contentRevision])).slice(7);
 const nextCursor = (offset: number) => `skill:${scope}:${offset}`;
 const start = cursor ? Number(cursor.split(':')[2]) : 0;
 if (cursor && (!Number.isSafeInteger(start) || start <= 0 || cursor !== nextCursor(start))) {
  throw new DesignError('invalid_input', 'Skill cursor differs from the working copy or revision');
 }
 // This metadata projection selects one fixed member. It carries no project source selectors.
 const reader = await workspace.openCanonicalSnapshot(workingCopyId, contentRevision, { requireSaved: true, lease: true });
 const manifest = await readDescriptor(reader, 'design.manifest.json', manifestSchema);
 if (manifest.projectId !== workspace.findWorkingCopy(workingCopyId)?.projectId) {
  throw new DesignError('source_conflict', 'Saved manifest differs from the registered project');
 }
 const result: SystemSkillPage = { workingCopyId, contentRevision, view: 'skill' };
 if (!reader.members.has(SNAPSHOT_SKILL_PATH)) {
  if (cursor) throw new DesignError('invalid_input', 'Skill cursor refers to a missing document');
  return result;
 }
 return readSourcePage(reader, SNAPSHOT_SKILL_PATH, start, chunk =>
  ({ ...result, chunk, ...(chunk.complete ? {} : { nextCursor: nextCursor(chunk.nextOffset) }) }));
}
