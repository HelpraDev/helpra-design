import { readdir, lstat, unlink, utimes } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { orcaTargetRestorationSchema } from '../../contracts/agent-delivery.js';
import { agentTargetKeySchema, t3ThreadIdSchema } from '../../contracts/agent-providers.js';
import { DesignError } from '../../contracts/common.js';
import { acquireSourceLock } from '../../project/locks.js';
import { atomicProjectWrite, isMissing, jsonText, readProjectBytes, resolveProjectPath } from '../../project/paths.js';
import { botChatSchema, orcaWorktreeInstanceSchema } from './orca-recipient.js';

export const t3BindingSchema = z.strictObject({ instanceId: agentTargetKeySchema.shape.instanceId, projectId: t3ThreadIdSchema });
export const targetIdentitySchema = z.union([
  z.strictObject({ projectId: t3ThreadIdSchema, createdAt: z.iso.datetime({ offset: true }) }),
  z.strictObject({ orcaBotChat: botChatSchema }),
  z.strictObject({ orcaStandalone: z.union([z.literal(true), z.literal('bridge')]) }),
]);
export const rememberedTargetSchema = z.strictObject({
  key: agentTargetKeySchema, label: z.string().max(512), identity: targetIdentitySchema.optional(),
  orcaWorktree: orcaWorktreeInstanceSchema.optional(),
  orcaRestoration: orcaTargetRestorationSchema.optional(),
});
const preferencesSchema = z.strictObject({
  version: z.number().int().nonnegative(),
  epoch: z.uuid().optional(),
  selected: rememberedTargetSchema.optional(),
  previous: z.array(rememberedTargetSchema).max(24).optional(),
  binding: t3BindingSchema.optional(),
  requested: z.boolean(),
});
export type TargetPreferences = z.infer<typeof preferencesSchema>;
export const defaultTargetPreferences: Readonly<TargetPreferences> = { version: 0, requested: true };

export async function acquireAgentStateLock(root: string, relative: string): Promise<() => Promise<void>> {
  for (let attempt = 0; ; attempt++) {
    try { return await acquireSourceLock(root, relative); }
    catch (error) {
      if (!(error instanceof DesignError) || error.code !== 'writer_busy' || attempt === 99) throw error;
      await delay(20);
    }
  }
}

const preferenceDirectory = 'agent-target-preferences';
const preferenceFile = /^[a-f0-9]{64}\.json$/;
const touchIntervalMs = 60 * 60 * 1000;
export const inactiveTargetPreferenceTtlMs = 30 * 24 * touchIntervalMs;

export class AgentTargetPreferences {
  private nextSweep = 0;

  private async sweep(now: number) {
    const directory = await resolveProjectPath(this.stateDir, preferenceDirectory, { internal: true });
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !preferenceFile.test(entry.name)) continue;
      const key = preferenceDirectory + '/' + entry.name.slice(0, -5);
      try {
        const file = await resolveProjectPath(this.stateDir, key + '.json', { internal: true });
        if ((await lstat(file)).mtimeMs > now - inactiveTargetPreferenceTtlMs) continue;
        const unlock = await acquireSourceLock(this.stateDir, key + '.lock');
        try {
          const metadata = await lstat(file);
          if (metadata.isFile() && metadata.mtimeMs <= now - inactiveTargetPreferenceTtlMs) await unlink(file);
        } finally { await unlock(); }
      } catch { /* A concurrent reader, writer, or sweep can own this entry. */ }
    }
  }
  constructor(private readonly stateDir: string) {}

  private key(session: string, workingCopyId: string) {
    return preferenceDirectory + '/' + createHash('sha256').update(JSON.stringify([session, workingCopyId])).digest('hex');
  }

  private async readFile(key: string, now: number, touch = false): Promise<TargetPreferences> {
    try {
      const file = await resolveProjectPath(this.stateDir, key + '.json', { internal: true });
      const metadata = await lstat(file);
      if (metadata.isFile() && metadata.mtimeMs <= now - inactiveTargetPreferenceTtlMs) {
        await unlink(file);
        return defaultTargetPreferences;
      }
      const prefs = preferencesSchema.parse(JSON.parse((await readProjectBytes(this.stateDir, key + '.json', true)).toString('utf8')));
      if (touch && metadata.isFile() && metadata.mtimeMs <= now - touchIntervalMs) {
        await utimes(file, now / 1000, now / 1000).catch(() => undefined);
      }
      return prefs;
    } catch (error) {
      if (isMissing(error)) return defaultTargetPreferences;
      throw error;
    }
  }

  async read(session: string, workingCopyId: string): Promise<TargetPreferences> {
    const key = this.key(session, workingCopyId);
    const unlock = await acquireAgentStateLock(this.stateDir, key + '.lock');
    const now = Date.now();
    try {
      return await this.readFile(key, now, true);
    } finally {
      await unlock();
      if (now >= this.nextSweep) {
        this.nextSweep = now + touchIntervalMs;
        void this.sweep(now).catch(() => undefined);
      }
    }
  }

  async change(session: string, workingCopyId: string, version: number, update: (current: TargetPreferences) => TargetPreferences) {
    const key = this.key(session, workingCopyId);
    const unlock = await acquireAgentStateLock(this.stateDir, key + '.lock');
    try {
      const current = await this.readFile(key, Date.now());
      if (current.version !== version) throw new DesignError('review_conflict', 'Agent selection changed');
      await atomicProjectWrite(this.stateDir, key + '.json', jsonText(preferencesSchema.parse({
        ...update(current), version: current.version + 1, epoch: current.epoch ?? randomUUID(),
      })), true);
    } finally { await unlock(); }
  }
}
