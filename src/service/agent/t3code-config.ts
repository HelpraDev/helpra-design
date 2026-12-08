import { createHash } from 'node:crypto';
import path from 'node:path';
import { DesignError } from '../../contracts/common.js';
import type { ServiceMode } from '../../contracts/service.types.js';

export type T3Config = {
  env: NodeJS.ProcessEnv;
  baseDir?: string;
  serviceRoot: string;
};

export function t3Configuration(mode: ServiceMode, serviceRoot: string, env = process.env): T3Config | undefined {
  if (mode === 'external') return undefined;
  const enabled = env.DESIGN_T3_ENABLED;
  if (enabled !== undefined && enabled !== '0' && enabled !== '1') {
    throw new DesignError('invalid_input', 'DESIGN_T3_ENABLED must be 0 or 1');
  }
  if (enabled === '0' || (mode !== 'local' && enabled !== '1')) return undefined;
  const baseDir = env.T3_BASE_DIR;
  if (baseDir !== undefined && (!path.isAbsolute(baseDir) || /[\p{Cc}]/u.test(baseDir))) {
    throw new DesignError('invalid_input', 'T3_BASE_DIR must be an absolute directory');
  }
  return { env: { ...env }, baseDir, serviceRoot };
}

export function t3InstanceId(config: T3Config, invocationPath: string): string {
  const { env, baseDir } = config;
  return 't3-' + createHash('sha256')
    .update(JSON.stringify([invocationPath, baseDir ?? env.T3CODE_HOME ?? null, env.HOME, env.USERPROFILE]))
    .digest('hex').slice(0, 32);
}
