import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DesignError, type ChangeScope } from '../contracts/common.js';
import { localComponentDirs } from '../contracts/project-component-dirs.js';
import { manifestSchema, type ApplyChangesInput, type Manifest, type WorkspaceService } from '../contracts/project.js';
import type { ReviewService, Thread } from '../contracts/review.js';
import type { Component } from '../contracts/system.js';
import type { DesignService, PreflightInput } from '../system/index.js';

export async function activeThreads(review: ReviewService, workingCopyId: string): Promise<Thread[]> {
  const threads: Thread[] = [];
  let cursor: string | undefined;
  do {
    const page = await review.listComments({ workingCopyId, limit: 200, ...(cursor ? { cursor } : {}) });
    threads.push(...page.threads.map(({ thread }) => thread).filter((thread) => thread.status !== 'resolved'));
    cursor = page.nextCursor;
  } while (cursor);
  return threads;
}

function ancestors(components: Component[], id: string): Set<string> {
  const ids = new Set([id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const component of components) if (ids.has(component.id)) for (const base of component.baseComponentIds) if (!ids.has(base)) { ids.add(base); changed = true; }
  }
  return ids;
}

/** Shared-file edits may change any variant, regardless of the caller's label. */
function inferredComponents(components: Component[], input: ApplyChangesInput): Set<string> | undefined {
  const touched = new Set<string>();
  for (const change of input.changes) {
    const owners = components.filter((component) => change.path.startsWith(`${path.posix.dirname(component.source.path)}/`));
    if (!owners.length) return undefined;
    for (const owner of owners) touched.add(owner.id);
  }
  if (input.changeScope.componentId) touched.add(input.changeScope.componentId);
  return new Set(components.filter((component) => [...ancestors(components, component.id)].some((id) => touched.has(id))).map((component) => component.id));
}

export function requirementGroup(scope: ChangeScope, threads: Thread[], components: Component[]): Thread[] {
  const bases = scope.componentId ? ancestors(components, scope.componentId) : new Set<string>();
  return threads.filter((thread) => {
    const other = thread.changeScope;
    if (other.kind === 'project') return true;
    if (scope.componentId && other.componentId) {
      if (!bases.has(other.componentId)) return false;
      return other.kind !== 'variant' || (scope.kind === 'variant' && scope.variant === other.variant);
    }
    if (scope.kind === 'token' && other.kind === 'token') return scope.tokenPath === other.tokenPath;
    return scope.kind === 'artboard' && other.kind === 'artboard' && scope.artboardId === other.artboardId;
  });
}

/** A component-wide requirement also constrains each of its declared variants. */
export function comparisonScopes(threads: Thread[], components: Component[]): ChangeScope[] {
  const scopes = threads.flatMap((thread) => {
    const scope = thread.changeScope;
    if (scope.kind !== 'component') return [scope];
    const component = components.find((item) => item.id === scope.componentId);
    return [scope, ...Object.keys(component?.variants ?? {}).map((variant): ChangeScope => ({ kind: 'variant', componentId: scope.componentId, variant }))];
  });
  return [...new Map(scopes.map((scope) => [JSON.stringify(scope), scope])).values()];
}

async function onlySharedPackageReferences(workspace: WorkspaceService, input: ApplyChangesInput): Promise<boolean> {
  const [change] = input.changes;
  if (input.changeScope.kind !== 'project' || input.requirements?.length || input.threadRefs?.length ||
    input.changes.length !== 1 || change?.path !== 'design.manifest.json' || change.encoding === 'base64' ||
    change.content === null || !workspace.readManifest) return false;
  let candidate: unknown;
  try { candidate = JSON.parse(change.content); } catch { return false; }
  const next = manifestSchema.safeParse(candidate);
  if (!next.success) return false;
  const before = await workspace.readManifest(input.workingCopyId, input.expectedRevision);
  const shared = (manifest: Manifest) => manifest.componentDirs?.filter(entry => typeof entry !== 'string') ?? [];
  if (!shared(before).length && !shared(next.data).length) return false;
  const renderInputs = ({ componentDirs, defaultComponentDir, ...rest }: Manifest) => ({
    ...rest, componentDirs: localComponentDirs(componentDirs),
    defaultComponentDir: defaultComponentDir ?? localComponentDirs(componentDirs)[0],
  });
  return isDeepStrictEqual(renderInputs(before), renderInputs(next.data));
}

async function checkMutation(workspace: WorkspaceService, design: DesignService, review: ReviewService, input: ApplyChangesInput): Promise<void> {
  // Shared directory references affect discovery only. The transaction still checks the expected revision.
  if (await onlySharedPackageReferences(workspace, input)) return;
  const context = await design.getContext({ workingCopyId: input.workingCopyId, contentRevision: input.expectedRevision });
  const affected = inferredComponents(context.components, input);
  const all = await activeThreads(review, input.workingCopyId);
  const topologyOnly = input.changes.every((change) => /^canvases\/.+\/(canvas|page|artboard)\.json$/.test(change.path));
  const changedArtboards = new Set(context.topology.artboards.filter((artboard) => input.changes.some((change) => change.path === artboard.path)).map(({ value }) => value.id));
  const threads = all.filter((thread) => {
    if (topologyOnly) return thread.changeScope.kind === 'artboard' && changedArtboards.has(thread.changeScope.artboardId ?? '');
    return !affected || thread.changeScope.kind === 'project' || Boolean(thread.changeScope.componentId && affected.has(thread.changeScope.componentId));
  });
  const byId = new Map(all.map((thread) => [thread.id, thread]));
  for (const ref of input.threadRefs ?? []) {
    const thread = byId.get(ref.threadId) ?? await review.getThread(input.workingCopyId, ref.threadId);
    if (thread.threadVersion !== ref.threadVersion) throw new DesignError('thread_conflict', 'A referenced discussion changed.', { thread });
  }
  const callerRequirements: PreflightInput['requirements'] = [];
  for (const requirement of input.requirements ?? []) {
    const thread = byId.get(requirement.threadId);
    if (!thread || !threads.includes(thread) || requirement.threadVersion !== thread.threadVersion) throw new DesignError('thread_conflict', 'Structured requirements must reference a current relevant discussion version.');
    callerRequirements.push(requirement);
  }
  const threadRefs = threads.map((thread) => ({ threadId: thread.id, threadVersion: thread.threadVersion }));
  for (const scope of comparisonScopes(threads, context.components)) {
    const group = requirementGroup(scope, threads, context.components);
    const requirements: PreflightInput['requirements'] = group.flatMap((thread) => (thread.requirements ?? []).map((requirement) => ({ ...requirement, threadId: thread.id, threadVersion: thread.threadVersion })));
    requirements.push(...callerRequirements.filter((requirement) => group.some((thread) => thread.id === requirement.threadId)));
    const plan = await design.preflightChange({ workingCopyId: input.workingCopyId, expectedRevision: input.expectedRevision, changeScope: scope, requirements, threadRefs });
    if (plan.conflicts.length) throw new DesignError('requirement_conflict', 'Open discussions contain incompatible structured requirements.', { conflicts: plan.conflicts, impact: plan.impact });
  }
  await design.preflightChange({ ...input, requirements: [], threadRefs });
  const current = await workspace.revision(input.workingCopyId);
  if (current.contentRevision !== input.expectedRevision) throw new DesignError('source_conflict', 'Source changed during mutation preflight.', { currentRevision: current.contentRevision });
}

/** Keep review stable only through the final source commit; revisions remain separate. */
export function createMutationGate(workspace: WorkspaceService, design: DesignService, review: ReviewService) {
  return async (input: ApplyChangesInput): Promise<() => Promise<void>> => {
    const release = await review.acquireMutationLease(input.workingCopyId);
    try { await checkMutation(workspace, design, review, input); return release; }
    catch (error) { await release(); throw error; }
  };
}
