import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { OrcaCommand } from './orca.js';
import { orcaTabMarkerParam, orcaTabTitleSuffix, type OrcaBrowserContext } from '../../contracts/orca-browser-context.js';
import { uiSessionIdSchema } from '../../contracts/ui-session.js';
import { idSchema } from '../../contracts/common.schemas.js';

const tabSchema = z.object({
  worktreeId: z.string(), url: z.string(), active: z.boolean(),
  title: z.string().nullish(),
  loaded: z.boolean().optional(),
  browserPageId: z.string().optional(),
  generation: z.number().int().nonnegative().optional(),
});
const currentTabSchema = z.union([z.object({ tab: tabSchema }), tabSchema]);
export type OrcaEditorTab = z.infer<typeof tabSchema>;

export function orcaWorktreeInstance(worktreeId: string, workingCopyId: string) {
  return 'worktree-' + createHash('sha256').update(JSON.stringify([workingCopyId, worktreeId])).digest('hex');
}

function orcaTabUrl(value: string, origin: string, exactOrigin: boolean): URL | undefined {
  try {
    const url = new URL(value);
    const expected = new URL(origin);
    const loopback = (host: string) => ['localhost', '127.0.0.1', '[::1]'].includes(host);
    if (url.origin === expected.origin || !exactOrigin && url.protocol === expected.protocol &&
      url.port === expected.port && loopback(url.hostname) && loopback(expected.hostname)) return url;
  } catch { /* Ignore tabs without a valid editor URL. */ }
}

export function editorUrl(value: string, origin: string, exactOrigin: boolean): URL | undefined {
  const url = orcaTabUrl(value, origin, exactOrigin);
  if (url?.pathname === '/' && !url.username && !url.password) return url;
}

export function scopedOrcaEditors<T extends { worktreeId: string }>(
  worktrees: readonly T[], tabs: readonly OrcaEditorTab[], origin: string, external: boolean, scope?: string,
) {
  const copies = new Map<string, Set<string>>();
  const loaded = new Map<string, Set<string>>();
  for (const tab of tabs) {
    const params = editorUrl(tab.url, origin, external)?.searchParams.getAll('workingCopyId') ?? [];
    if (!params.length) continue;
    const scopes = copies.get(tab.worktreeId) ?? new Set<string>();
    for (const copy of params) scopes.add(copy);
    if (params.length !== 1) scopes.add('');
    copies.set(tab.worktreeId, scopes);
    const copy = loadedEditorCopy(tab, origin, external);
    if (copy) {
      const loadedCopies = loaded.get(tab.worktreeId) ?? new Set<string>();
      loadedCopies.add(copy);
      loaded.set(tab.worktreeId, loadedCopies);
    }
  }
  // Orca reports chats by worktree, so multiple copies in one worktree do not identify a chat's owner.
  return worktrees.flatMap(worktree => {
    const scopes = copies.get(worktree.worktreeId);
    if (scopes?.size !== 1) return [];
    const [workingCopyId] = scopes;
    return workingCopyId && loaded.get(worktree.worktreeId)?.has(workingCopyId) && (!scope || scope === workingCopyId)
      ? [{ worktree, browserActive: false, workingCopyId }] : [];
  });
}

export function activeOrcaEditors(tabs: readonly OrcaEditorTab[], origin: string, workingCopyId?: string) {
  if (!workingCopyId) return [];
  return tabs.filter(tab => tab.active && editorUrl(tab.url, origin, false)?.searchParams.getAll('workingCopyId').includes(workingCopyId));
}

export type OrcaPageContext = { tabs: readonly OrcaEditorTab[]; editor?: OrcaEditorTab; legacy: boolean; marker?: string };

export function scopedEditorTabs(tabs: readonly OrcaEditorTab[], origin: string, workingCopyId: string) {
  return tabs.filter(tab => editorCopy(tab, origin, false) === workingCopyId);
}

function hasOrcaPageOwner(tab: OrcaEditorTab) {
  return Boolean(tab.worktreeId && tab.generation !== undefined && uiSessionIdSchema.safeParse(tab.browserPageId).success);
}

export function hasModernOrcaEditor(tabs: readonly OrcaEditorTab[], origin: string, workingCopyId: string) {
  return tabs.some(tab => loadedEditorCopy(tab, origin, false) === workingCopyId && hasOrcaPageOwner(tab));
}

export function markedOrcaEditor(tabs: readonly OrcaEditorTab[], origin: string, workingCopyId: string, marker: string,
  challenge?: string) {
  const titleSuffix = challenge && orcaTabTitleSuffix(challenge);
  const matches = tabs.flatMap(tab => {
    const markers = editorUrl(tab.url, origin, false)?.searchParams.getAll(orcaTabMarkerParam);
    if (!markers) return [];
    const titleMatch = titleSuffix && !markers.length && tab.title?.endsWith(titleSuffix);
    return markers.includes(marker) || titleMatch ? [{ tab, markers, titleMatch }] : [];
  });
  const [match] = matches;
  // A loading or foreign-copy duplicate is still evidence of a URL collision.
  if (matches.length !== 1 || !match || match.markers.length > 1) return;
  if (challenge && !match.titleMatch) return;
  const { tab } = match;
  if (loadedEditorCopy(tab, origin, false) !== workingCopyId || !hasOrcaPageOwner(tab)) return;
  if (tabs.some(other => other !== tab && other.browserPageId === tab.browserPageId)) return;
  return tab;
}

export function sameOrcaPageOwner(left: OrcaEditorTab | undefined, right: OrcaEditorTab | undefined): boolean {
  return left?.worktreeId === right?.worktreeId && left?.browserPageId === right?.browserPageId && left?.generation === right?.generation;
}

export function externalOrcaEditor(matching: readonly OrcaEditorTab[], worktrees: readonly { worktreeId: string; isActive: boolean }[]) {
  const focused = worktrees.filter(item => item.isActive);
  if (focused.length > 1) return;
  const [workspace] = focused;
  const [only] = matching;
  if (!workspace) return matching.length === 1 && only?.loaded === true ? only : undefined;
  const owned = matching.filter(tab => tab.loaded === true && tab.worktreeId === workspace.worktreeId);
  return owned.find(tab => tab.active) ?? owned[0];
}

export function legacyOrcaEditor(tabs: readonly OrcaEditorTab[], origin: string, workingCopyId: string) {
  // A partially reported modern page must never authorize the legacy path.
  if (tabs.some(tab => tab.browserPageId !== undefined || tab.generation !== undefined ||
    orcaTabUrl(tab.url, origin, false)?.searchParams.has(orcaTabMarkerParam))) return;
  const matching = tabs.filter(tab => editorUrl(tab.url, origin, false)?.searchParams.getAll('workingCopyId').includes(workingCopyId));
  const [only] = matching;
  if (matching.length === 1 && only?.worktreeId && loadedEditorCopy(only, origin, false) === workingCopyId) return only;
}

export function currentOrcaEditors(tabs: readonly OrcaEditorTab[], origin: string,
  workingCopyId: string | undefined, worktrees: readonly { worktreeId: string; isActive: boolean }[],
  followFocus: boolean, context?: OrcaBrowserContext): readonly OrcaEditorTab[] | undefined {
  if (!workingCopyId) return [];
  if (!context) return followFocus ? activeOrcaEditors(tabs, origin, workingCopyId) : [];
  if (context === 'legacy') {
    const editor = legacyOrcaEditor(tabs, origin, workingCopyId);
    return editor ? [editor] : undefined;
  }
  const matching = scopedEditorTabs(tabs, origin, workingCopyId);
  const editor = context === 'external' ? externalOrcaEditor(matching, worktrees)
    : markedOrcaEditor(tabs, origin, workingCopyId, context);
  return editor ? [editor] : undefined;
}

export function orcaEditorTopology(tabs: readonly OrcaEditorTab[], origin: string, workingCopyId: string, followFocus: boolean) {
  const editors = tabs.flatMap(tab => {
    const copies = editorUrl(tab.url, origin, false)?.searchParams.getAll('workingCopyId');
    return copies?.length ? [{ tab, copies }] : [];
  });
  const worktrees = new Set(editors.filter(({ copies }) => copies.includes(workingCopyId)).map(({ tab }) => tab.worktreeId));
  return editors.filter(({ tab }) => worktrees.has(tab.worktreeId)).map(({ tab, copies }) =>
    JSON.stringify([tab.worktreeId, tab.url, copies, tab.loaded, tab.browserPageId, tab.generation, followFocus && tab.active])).sort();
}

export async function readOrcaTabs(run: OrcaCommand, signal?: AbortSignal) {
  return z.object({ tabs: z.array(tabSchema) }).parse(await run(['tab', 'list', '--worktree', 'all', '--json'], signal, 'discovery')).tabs;
}

function loadedEditorCopy(tab: OrcaEditorTab, origin: string, exactOrigin: boolean) {
  return tab.loaded === true ? editorCopy(tab, origin, exactOrigin) : undefined;
}

function editorCopy(tab: OrcaEditorTab, origin: string, exactOrigin: boolean) {
  const params = editorUrl(tab.url, origin, exactOrigin)?.searchParams.getAll('workingCopyId');
  return params?.length === 1 ? idSchema.safeParse(params[0]).data : undefined;
}

export function hasLoadedOrcaEditor(tabs: readonly OrcaEditorTab[], origin: string, workingCopyId: string): boolean {
  return tabs.some(tab => loadedEditorCopy(tab, origin, false) === workingCopyId);
}

export function otherOrcaEditors(tabs: readonly OrcaEditorTab[], origin: string, workingCopyId: string): ReadonlySet<string> {
  return new Set(tabs.flatMap(tab => {
    const copies = editorUrl(tab.url, origin, false)?.searchParams.getAll('workingCopyId') ?? [];
    return copies.length && (copies.length !== 1 || copies[0] !== workingCopyId) ? [tab.worktreeId] : [];
  }));
}

export async function readOrcaEditors<T extends { worktreeId: string; isArchived?: boolean; isActive: boolean }>(
  run: OrcaCommand, origin: string, desktop: readonly T[],
  { external, workingCopyId: scopedCopy, instanceId, snapshot }: {
    external: boolean; workingCopyId?: string; instanceId?: string; snapshot?: readonly OrcaEditorTab[];
  },
) {
  const worktrees = desktop.filter(worktree => !worktree.isArchived && (worktree.isActive || external || scopedCopy));
  if (!worktrees.length) return { editors: [], tabs: [] };
  const worktreeId = !scopedCopy && worktrees.length === 1 ? worktrees[0]?.worktreeId : undefined;
  const current = worktreeId && !external ? await currentOrcaTab(run, worktreeId) : undefined;
  const tabs = snapshot ?? (current?.active && current.worktreeId === worktreeId && editorUrl(current.url, origin, false)
    ? [current]
    : await readOrcaTabs(run));
  if (external || scopedCopy) {
    const exact = scopedOrcaEditors(worktrees, tabs, origin, external, scopedCopy);
    if (external) return { tabs, editors: exact.filter(({ worktree, workingCopyId }) => !instanceId?.startsWith('worktree-') ||
      instanceId === orcaWorktreeInstance(worktree.worktreeId, workingCopyId)) };
    const foreign = scopedCopy ? otherOrcaEditors(tabs, origin, scopedCopy) : new Set<string>();
    const unbound = worktrees.filter(worktree => worktree.isActive && !foreign.has(worktree.worktreeId) &&
      !exact.some(row => row.worktree === worktree)).flatMap(worktree => {
      const tabsInUse = tabs.filter(tab => tab.worktreeId === worktree.worktreeId && tab.loaded !== false && (tab.active || tab.loaded));
      const editors = tabsInUse.flatMap(tab => {
        const url = editorUrl(tab.url, origin, false);
        return url ? [{ url, active: tab.active }] : [];
      });
      const browserActive = editors.some(editor => editor.active);
      return (browserActive || editors.length === 1) && editors.every(({ url }) => !url.searchParams.has('workingCopyId'))
        ? [{ worktree, browserActive, workingCopyId: undefined }] : [];
    });
    return { tabs, editors: [...exact, ...unbound] };
  }
  const editors = worktrees.flatMap(worktree => {
    const workspaceTabs = tabs.filter(tab => tab.worktreeId === worktree.worktreeId);
    const editors = workspaceTabs.filter(tab => editorUrl(tab.url, origin, false));
    const browserActive = editors.some(tab => tab.active);
    // The current browser can be unrelated when an editor is loaded in another split pane.
    return browserActive || worktreeId && editors.filter(tab => tab.loaded).length === 1
      ? [{ worktree, browserActive, workingCopyId: undefined }] : [];
  });
  return { editors, tabs };
}

async function currentOrcaTab(run: OrcaCommand, worktreeId: string) {
  // The service runs outside Orca's worktrees, where the CLI cannot resolve "active".
  const selector = worktreeId.startsWith('folder:') ? worktreeId : 'id:' + worktreeId;
  const raw = await run(['tab', 'current', '--worktree', selector, '--json']).catch(() => undefined);
  const parsed = currentTabSchema.safeParse(raw).data;
  return parsed && ('tab' in parsed ? parsed.tab : parsed);
}
