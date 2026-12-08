import { isMainThread } from 'node:worker_threads';
import { directoryStrategy } from '../render/preview-cache-fs.js';
import { managedApplicationState } from './application-slot-lease.js';
import { tryAcquireTrialStartup } from './application-update-owners.js';
import { unverifiedSlot } from './application-update-storage.js';
import { applicationTrialEnvironment, applicationTrialReserved, applicationTrialStart, registerTrialStartup } from './application-update.js';

function awaitStartGrant(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send || !process.connected) { reject(unverifiedSlot()); return; }
    function complete(error?: Error) {
      process.off('message', message);
      process.off('disconnect', disconnected);
      if (error) reject(error);
      else resolve();
    }
    function disconnected() { complete(unverifiedSlot()); }
    function message(value: unknown) {
      if (value === applicationTrialStart) complete();
    }
    process.on('message', message);
    process.once('disconnect', disconnected);
    process.send(applicationTrialReserved, error => { if (error) complete(error); });
  });
}

async function prepareTrialStartup(): Promise<void> {
  if (!managedApplicationState) throw unverifiedSlot();
  const state = await directoryStrategy()(managedApplicationState);
  let release: (() => void) | undefined;
  try {
    try { release = await tryAcquireTrialStartup(state); }
    finally { await state.close(); }
    if (!release) throw unverifiedSlot();
    // A child can start only after it owns the instance lease and its supervisor grants startup.
    await awaitStartGrant();
    registerTrialStartup(release);
  } catch (error) {
    release?.();
    throw error;
  }
}

if (isMainThread && process.env[applicationTrialEnvironment] === '1') {
  Reflect.deleteProperty(process.env, applicationTrialEnvironment);
  await prepareTrialStartup();
}
