import { access, readdir, stat, utimes } from 'node:fs/promises';
import { describe, expect, test, vi } from 'vitest';
import { atomicProjectWrite } from '../../src/project/paths.js';
import { AgentTargetPreferences, inactiveTargetPreferenceTtlMs } from '../../src/service/agent/target-preferences.js';
import { agentFixture } from './agent-harness.js';

describe('disk retention for browser target preferences', () => {
  test('expires pins at the first read after restart and renews only fresh preferences', async () => {
    const fx = await agentFixture();
    try {
      const dir = fx.stateDir + '/agent-target-preferences';
      const prefs = new AgentTargetPreferences(fx.stateDir);
      const age = (Date.now() - inactiveTargetPreferenceTtlMs - 60_000) / 1000;
      const file = async (before: string[]) => {
        const name = (await readdir(dir)).find(entry => entry.endsWith('.json') && !before.includes(entry));
        if (!name) throw new Error('Expected a preference record');
        return dir + '/' + name;
      };
      await prefs.change('orphan', fx.workingCopyId, 0, data => ({ ...data, requested: false }));
      const stale = await file([]);
      const prior = await readdir(dir);
      await prefs.change('active', fx.workingCopyId, 0, data => ({ ...data, requested: false }));
      const active = await file(prior);
      const previous = await readdir(dir);
      await prefs.change('expired', fx.workingCopyId, 0, data => ({ ...data, requested: false }));
      const expired = await file(previous);
      const fresh = Date.now() / 1000 - 2 * 60 * 60;
      await Promise.all([utimes(stale, age, age), utimes(expired, age, age), utimes(active, fresh, fresh)]);
      const reviewRecord = 'review-evidence/example.json';
      await atomicProjectWrite(fx.stateDir, reviewRecord, '{}', true);
      await utimes(fx.stateDir + '/' + reviewRecord, age, age);

      const reopened = new AgentTargetPreferences(fx.stateDir);
      expect(await reopened.read('expired', fx.workingCopyId)).toEqual({ version: 0, requested: true });
      await expect(access(expired)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await reopened.read('active', fx.workingCopyId)).toMatchObject({ version: 1, requested: false });
      expect((await stat(active)).mtimeMs).toBeGreaterThan(fresh * 1000);
      await vi.waitFor(() => expect(access(stale)).rejects.toMatchObject({ code: 'ENOENT' }));
      await access(active);
      await access(fx.stateDir + '/' + reviewRecord);
      expect(await prefs.read('orphan', fx.workingCopyId)).toMatchObject({ version: 0 });
    } finally { await fx.close(); }
  });
});
