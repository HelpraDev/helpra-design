import { readFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import path from 'node:path';
import { publishPreviewState } from './preview-state-file.js';

export async function preparePreviewClock(state: string) {
 const boot = process.platform === 'linux'
  ? await readFile('/proc/sys/kernel/random/boot_id', 'utf8').then(value => value.trim(), () => undefined)
  : undefined;
 const anchor = { boot, uptime: uptime() * 1000, wall: Date.now() };
 const finish = (clean: boolean) => publishPreviewState(path.join(state, '.preview-clock.json'), JSON.stringify({ ...anchor, clean }));
 const running = await finish(false).then(() => true, () => false);
 return { running, finish };
}
