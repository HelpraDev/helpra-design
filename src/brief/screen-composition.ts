import { DesignError, relativePathSchema } from '../contracts/common.js';
import type { ProjectBrief } from '../contracts/project-brief.js';
import type { EntryPoint } from '../contracts/project.js';
import type { ProjectReadBudget, SnapshotReader } from '../contracts/project-read.types.js';
import { SCREEN_CONSTANTS_PATH } from '../contracts/screen-constants.js';
import { screenDocumentId } from '../contracts/screen-palette.js';
import { workspaceScreen, workspaceScreenName } from '../contracts/screen-workspace-template.js';
import {
 SCREEN_ARCHIVE_SHARD_PATTERN, SCREEN_PUBLIC_POOL_PATH, SCREEN_RECIPE_SUFFIX, summarizeScreenPool,
 type ScreenPoolItemSummary,
} from '../contracts/project-brief-screen-pool.js';

type CompositionBrief = ProjectBrief['screenComposition'];
type Example = NonNullable<Extract<CompositionBrief, { mode: 'component-pool-v1' }>['example']>;

function creationExample(components: ScreenPoolItemSummary[]): Example | undefined {
 const workspace = workspaceScreen(components.map(component => component.id));
 if (workspace && components.some(component => component.id === screenDocumentId)) {
  return {
   operation: 'design_mutate_topology', kind: 'create', entity: 'artboard',
   value: {
    name: workspaceScreenName,
    composition: { schemaVersion: 1, body: [{ use: screenDocumentId, slots: [[workspace]] }] },
   },
  };
 }
 const heading = components.find(component => component.id === 'helpra.heading');
 const item = heading ?? components.find(component => component.slots.some(slot => slot.kind === 'text'));
 if (!item) return undefined;
 const slots = item.slots.map(slot => slot.kind === 'text' ? ['Обзор'] : []);
 const leaf = { use: item.id, slots };
 const document = heading && components.some(component => component.id === screenDocumentId);
 const node: Example['value']['composition']['body'][0] = document ? { use: screenDocumentId, slots: [[leaf]] } : leaf;
 return {
  operation: 'design_mutate_topology', kind: 'create', entity: 'artboard',
  value: { name: 'Обзор', composition: { schemaVersion: 1, body: [node] } },
 };
}

export async function screenCompositionBrief(
 reader: SnapshotReader, enabled: boolean, includeComponents: boolean, budget: ProjectReadBudget, warnings: Set<string>,
): Promise<CompositionBrief> {
 if (!enabled) return { mode: 'legacy' };
 const mode: Extract<CompositionBrief, { mode: 'component-pool-v1' }> = {
  mode: 'component-pool-v1', publicPoolPath: SCREEN_PUBLIC_POOL_PATH,
  recipeSuffix: SCREEN_RECIPE_SUFFIX, archiveShardPattern: SCREEN_ARCHIVE_SHARD_PATTERN,
  ...(reader.members.has(SCREEN_CONSTANTS_PATH) && { constantsPath: SCREEN_CONSTANTS_PATH }),
 } as const;
 if (!reader.members.has(SCREEN_PUBLIC_POOL_PATH)) {
  warnings.add('The saved project has no public screen pool.');
  return mode;
 }
 const { content } = await reader.readFile(SCREEN_PUBLIC_POOL_PATH);
 try {
  const publicComponents = budget.parseJson(content, summarizeScreenPool);
  const example = creationExample(publicComponents);
  return { ...mode, ...(includeComponents ? { publicComponents } : {}), ...(example ? { example } : {}) };
 } catch (error) {
  if (error instanceof SyntaxError) throw new DesignError('invalid_input', 'The saved screen pool is invalid JSON.');
  throw error;
 }
}

export function sampleCompositionPath(reader: SnapshotReader, entry: EntryPoint): string | undefined {
 const path = entry.path + SCREEN_RECIPE_SUFFIX;
 if (entry.kind === 'html' && reader.members.has(path) && relativePathSchema.safeParse(path).success) return path;
 return undefined;
}
