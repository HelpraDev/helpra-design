import { rename } from 'node:fs/promises';
import { get, type IncomingMessage } from 'node:http';
import { expect, test, vi } from 'vitest';
import { externalEditorEventSchema, type ExternalEditorEvent, type GitEditorEvent, type GitStatusEvent } from '../../src/contracts/external-editor-events.js';
import { systemsPath } from '../../src/contracts/system-ui-library.js';
import { nextGitEventSequence } from '../../src/service/editor-event-writer.js';
import { LocalGitHttp } from '../../src/service/local-git-http.js';
import { result } from '../fixtures/external-account.js';
import { gitCreationFixture } from '../fixtures/git-creation.js';
import { gitCreationHttp, importedSystem } from '../fixtures/git-creation-http.js';

test('refreshes local SSE on root disappearance and return, and checks only the target on a delta', async () => {
  const git = await gitCreationFixture();
  const app = await gitCreationHttp(git, 'local');
  const stop = new AbortController();
  try {
    if (!app.local) throw new Error('Missing local editor fixture');
    const { workspace, controlOrigin } = app.local;
    const { systemId } = result(await app.request(systemsPath, 'POST', { name: 'Local status root' }), importedSystem);
    const root = workspace.designSystemRoot(systemId);
    const status: GitStatusEvent = { type: 'git-sync-state', target: 'system', targetId: systemId,
      view: { status: 'synced', version: 1, lastErrorCode: null, lastSyncedAt: 1, lastCheckedAt: 1 } };
    const snapshot = vi.spyOn(LocalGitHttp.prototype, 'statusSnapshot').mockImplementation(async () => ({
      seq: nextGitEventSequence(), statuses: [status],
    }));
    let delta: ((event: GitEditorEvent) => void) | undefined;
    const subscription = vi.spyOn(LocalGitHttp.prototype, 'onChange').mockImplementation(listener => {
      delta = listener;
      return () => { delta = undefined; };
    });
    const catalog = vi.spyOn(workspace, 'listDesignSystems');
    const selected = vi.spyOn(workspace, 'designSystemAvailable');
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        get(new URL('/api/events', controlOrigin), { signal: stop.signal }, resolve).on('error', reject);
      });
      const events: ExternalEditorEvent[] = [];
      let buffered = '';
      response.setEncoding('utf8').on('data', (chunk: string) => {
        buffered += chunk;
        const lines = buffered.split('\n\n');
        buffered = lines.pop() ?? '';
        for (const line of lines) if (line.startsWith('data: ')) events.push(externalEditorEventSchema.parse(JSON.parse(line.slice(6))));
      }).on('error', () => undefined);
      const lastFrame = () => events.filter(event => event.type === 'git-sync-snapshot-frame').at(-1);
      await expect.poll(lastFrame).toMatchObject({ statuses: [status] });
      const initial = lastFrame()?.seq ?? 0;

      catalog.mockClear();
      if (!delta) throw new Error('Missing local Git subscription');
      delta({ ...status, seq: nextGitEventSequence() });
      await expect.poll(() => events.find(event => event.type === 'git-sync-state')).toMatchObject(status);
      expect(selected).toHaveBeenCalledExactlyOnceWith(systemId, 'local');
      expect(catalog).not.toHaveBeenCalled();

      await rename(root, root + '-offline');
      await expect.poll(lastFrame, { timeout: 12_000 }).toMatchObject({ statuses: [] });
      const removed = lastFrame()?.seq ?? 0;
      expect(removed).toBeGreaterThan(initial);
      const offlineSeq = nextGitEventSequence();
      delta({ ...status, seq: offlineSeq });
      await expect.poll(() => selected.mock.calls.length).toBe(2);

      await rename(root + '-offline', root);
      await expect.poll(lastFrame, { timeout: 12_000 }).toMatchObject({ statuses: [status] });
      expect(lastFrame()?.seq).toBeGreaterThan(removed);
      expect(events.some(event => event.type === 'git-sync-state' && event.seq === offlineSeq)).toBe(false);
      expect(response.destroyed).toBe(false);
    } finally {
      stop.abort();
      catalog.mockRestore();
      selected.mockRestore();
      subscription.mockRestore();
      snapshot.mockRestore();
    }
  } finally { await app.close(); await git.close(); }
}, 40_000);
