import { z } from 'zod';
import type { OrcaCommand } from './orca.js';

const snapshotBounds = z.object({ truncated: z.boolean().optional(), totalCount: z.number().int().nonnegative().optional() });

const desktopSchema = snapshotBounds.extend({
  worktrees: z.array(z.object({
    worktreeId: z.string(), isActive: z.boolean(), isArchived: z.boolean().optional(), hostId: z.string().optional(),
    displayName: z.string().optional(), bot: z.string().nullish(), botHome: z.boolean().nullish(),
    agents: z.array(z.object({
      address: z.string().nullish(), orcaSessionId: z.string().nullish(), paneKey: z.string().nullish(),
      conversationName: z.string().nullish(),
      displayName: z.string().nullish(), agentType: z.string().nullish(), parentPaneKey: z.string().nullish(),
      structuredHostOwned: z.boolean().nullish(),
      state: z.string().nullish(), mainAgent: z.object({ state: z.string().nullish() }).nullish(),
    })).default([]),
  })),
});
export const terminalSchema = snapshotBounds.extend({
  topologyRevisions: z.record(z.string(), z.number().int().nonnegative()).optional(),
  visualLayouts: z.array(z.object({ worktreeId: z.string(), root: z.unknown() })).default([]),
  terminals: z.array(z.object({
    worktreeId: z.string(), tabId: z.string(), leafId: z.string(), handle: z.string(),
    connected: z.boolean(), writable: z.boolean(), orphaned: z.boolean().optional(),
  })),
});

export type OrcaDesktop = z.infer<typeof desktopSchema>;

export function partialSnapshot(snapshot: z.infer<typeof snapshotBounds>, count: number): boolean {
  return snapshot.truncated === true || (snapshot.totalCount ?? count) > count;
}

export async function readOrcaDesktop(run: OrcaCommand, signal?: AbortSignal): Promise<OrcaDesktop | undefined> {
  return desktopSchema.safeParse(await run(['worktree', 'ps', '--json'], signal, 'discovery').catch(() => null)).data;
}
