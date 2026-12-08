import { DesignError } from '../../../contracts/design-error.js';
import { validateOrigin } from '../../../contracts/origins.js';
import { createServiceClient } from '../../client.js';
import { externalIdentity, loginExternal, readPatEnv } from './login.js';
import { externalAccess, logoutExternal } from './refresh.js';

type Flags = Map<string, string | true>;
function invalid() {
  return new DesignError('invalid_input', 'Provide one HTTPS server origin and options listed in helpra-design --help.');
}

function stringFlag(flags: Flags, name: string): string | undefined {
  const value = flags.get(name);
  if (value === true) throw invalid();
  return value;
}

function toggle(flags: Flags, name: string): boolean {
  const value = flags.get(name);
  if (typeof value === 'string') throw invalid();
  return value === true;
}

export function personalOrigin(value: string): string {
  const origin = value.endsWith('/') ? value.slice(0, -1) : value;
  validateOrigin(origin, 'external');
  return origin;
}

export async function runCredentialCommand(command: 'login' | 'logout' | 'whoami', positional: string[], flags: Flags): Promise<void> {
  const known = command === 'login' ? ['origin', 'device', 'device-name', 'pat-stdin', 'pat-env'] : ['origin'];
  if ([...flags.keys()].some(name => !known.includes(name)) || positional.length > 1) throw invalid();
  const option = stringFlag(flags, 'origin');
  const argument = positional[0];
  if (Boolean(argument) === Boolean(option)) throw invalid();
  const issuer = personalOrigin(argument ?? option ?? '');
  if (command === 'logout') {
    await logoutExternal(issuer);
    process.stdout.write(JSON.stringify({ ok: true, data: { origin: issuer } }) + '\n');
    return;
  }
  if (command === 'whoami') {
    const user = await externalIdentity(issuer);
    process.stdout.write(JSON.stringify({ ok: true, data: { origin: issuer, ...user } }) + '\n');
    return;
  }
  const device = toggle(flags, 'device');
  const deviceName = stringFlag(flags, 'device-name');
  const patStdin = toggle(flags, 'pat-stdin');
  const patEnv = stringFlag(flags, 'pat-env');
  if (patStdin && patEnv || (device || deviceName) && (patStdin || patEnv)) throw invalid();
  const data = await loginExternal(issuer, { device, deviceName, patStdin, patEnv });
  if (process.stdout.isTTY && !patStdin && !patEnv) {
    process.stdout.write(`✓ Signed in to Helpra Design · ${issuer}\n`);
  } else {
    process.stdout.write(JSON.stringify({ ok: true, data }) + '\n');
  }
}

export async function runPersonalMcp(value: string, positional: string[], flags: Flags): Promise<void> {
  if (positional.length || [...flags.keys()].some(name => name !== 'origin' && name !== 'pat-env')) throw invalid();
  const issuer = personalOrigin(value);
  const variable = stringFlag(flags, 'pat-env');
  const { runExternalStdio } = await import('./stdio.js');
  return runExternalStdio(issuer, variable ? readPatEnv(variable) : undefined);
}

export async function personalServiceClient(value: string) {
  const origin = personalOrigin(value);
  const token = await externalAccess(origin, 'api');
  return createServiceClient({ origin, token, expectedActor: 'agent', remote: true });
}
