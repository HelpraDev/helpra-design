import { z } from 'zod';
import packageMetadata from '../../package.json' with { type: 'json' };
import { isNewerRelease, releaseVersionSchema, updateModeSchema, type UpdateApplyResult, type UpdateMode, type UpdateStatus } from '../contracts/application-update.js';
import { DesignError } from '../contracts/design-error.js';

const registry = 'https://registry.npmjs.org';
const releaseCacheMs = 5 * 60_000;
const failedCheckCacheMs = 60_000;
const packageReleaseSchema = z.object({ name: z.literal(packageMetadata.name), version: releaseVersionSchema });

export const applicationVersion: string = packageMetadata.version;
export const applicationRegistry: string = registry;
export const applicationPackage: string = packageMetadata.name;
export const applicationTrialEnvironment = 'HELPRA_DESIGN_UPDATE_TRIAL';
export const applicationReadySchema = z.strictObject({ event: z.literal('application-ready'), version: releaseVersionSchema });

export function announceApplicationReady(): void {
  if (process.env[applicationTrialEnvironment] === '1' && process.send && process.connected) {
    process.send({ event: 'application-ready', version: applicationVersion }, () => { /* The parent may have terminated. */ });
  }
}

export function readUpdateMode(override?: string): UpdateMode {
  const mode = updateModeSchema.safeParse(override ?? process.env.HELPRA_DESIGN_UPDATE_MODE ?? 'self_update');
  if (!mode.success) {
    const option = override === undefined ? 'HELPRA_DESIGN_UPDATE_MODE' : '--update-mode';
    throw new DesignError('invalid_input', `${option} must be self_update or kubernetes.`);
  }
  return mode.data;
}

async function latestPackageVersion(): Promise<string> {
  const response = await fetch(`${registry}/${encodeURIComponent(packageMetadata.name)}/latest`, {
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Update registry is unavailable.');
  return packageReleaseSchema.parse(await response.json()).version;
}

interface UpdateOptions {
  mode: UpdateMode;
  currentVersion?: string;
  latest?: () => Promise<string>;
  update?: (version: string) => Promise<void>;
}

export interface ApplicationUpdates {
  readonly mode: UpdateMode;
  status(eligible: boolean): Promise<UpdateStatus>;
  apply(version: string): Promise<UpdateApplyResult>;
}

export function createApplicationUpdates({ mode, currentVersion = applicationVersion, latest = latestPackageVersion,
  update }: UpdateOptions): ApplicationUpdates {
  let pending: Promise<string | null> | undefined;
  let cached: { version: string | null; expiresAt: number } | undefined;
  let phase: UpdateStatus['phase'] = 'idle';
  let applyingVersion: string | undefined;

  function available(): Promise<string | null> {
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.version);
    pending ??= latest().then(version => {
      cached = { version: isNewerRelease(version, currentVersion) ? version : null, expiresAt: Date.now() + releaseCacheMs };
      return cached.version;
    }, () => {
      cached = { version: null, expiresAt: Date.now() + failedCheckCacheMs };
      return null;
    }).finally(() => { pending = undefined; });
    return pending;
  }

  return {
    mode,
    async status(eligible) {
      const visible = eligible && (mode === 'kubernetes' || Boolean(update));
      return { mode, currentVersion, availableVersion: visible ? applyingVersion ?? await available() : null,
        phase: visible ? phase : 'idle' };
    },
    async apply(version) {
      if (mode !== 'self_update' || !update) throw new DesignError('missing_reference', 'Application update action is unavailable.');
      if (phase !== 'updating') {
        if (await available() !== version) throw new DesignError('update_conflict', 'This release is no longer the available update.');
        if (phase === 'idle' || phase === 'failed') {
          phase = 'updating';
          applyingVersion = version;
          // Installation and listener handoff do not hold the HTTP request open.
          void Promise.resolve().then(() => update(version)).catch(() => {
            phase = 'failed';
            applyingVersion = undefined;
          });
        }
      }
      if (applyingVersion !== version) throw new DesignError('update_conflict', 'Another version is being installed.');
      return { phase: 'updating' };
    },
  };
}
