import { z } from 'zod';

const paneGroupSchema = z.object({
  activeTabId: z.string(),
  tabs: z.array(z.object({
    tabId: z.string(), activeLeafId: z.string().nullish(), panes: z.unknown().optional(),
  })),
});
const paneBranchSchema = z.object({ first: z.unknown(), second: z.unknown(), children: z.array(z.unknown()).optional() });
const terminalPaneSchema = z.object({ type: z.literal('terminal'), leafId: z.string() });

function branchPanes(raw: unknown) {
  const branch = paneBranchSchema.safeParse(raw);
  return branch.success ? (branch.data.children ?? [branch.data.first, branch.data.second]).filter(Boolean) : [];
}

function terminalLeafIds(raw: unknown): string[] {
  const terminal = terminalPaneSchema.safeParse(raw);
  return terminal.success ? [terminal.data.leafId] : branchPanes(raw).flatMap(terminalLeafIds);
}

export function layoutPanes(raw: unknown): { active: string[]; terminals: string[] } {
  const groups = paneGroupSchema.safeParse(raw);
  if (groups.success) {
    const tab = groups.data.tabs.find(item => item.tabId === groups.data.activeTabId);
    return {
      active: tab?.activeLeafId ? [`${tab.tabId}:${tab.activeLeafId}`] : [],
      terminals: groups.data.tabs.flatMap(({ tabId, panes }) =>
        terminalLeafIds(panes).map(leafId => `${tabId}:${leafId}`)),
    };
  }
  const children = branchPanes(raw).map(layoutPanes);
  return { active: children.flatMap(item => item.active), terminals: children.flatMap(item => item.terminals) };
}
