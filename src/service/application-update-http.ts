import type { ServerResponse } from 'node:http';
import { unverifiedUpdateSlot, updateApplyInputSchema, updateApplyPath, updateSlotConflictDetails, updateStatusPath } from '../contracts/application-update.js';
import { DesignError } from '../contracts/design-error.js';
import { applicationVersion, type ApplicationUpdates } from './application-update.js';
import { sendJson } from './http-json.js';

export async function handleApplicationUpdate(target: string, method: string | undefined, response: ServerResponse,
  updates: ApplicationUpdates | undefined, eligible: boolean, body: () => Promise<unknown>): Promise<boolean> {
  if (target === updateStatusPath && method === 'GET') {
    const data = updates ? await updates.status(eligible) : {
      mode: 'self_update', currentVersion: applicationVersion, availableVersion: null, phase: 'idle',
    };
    sendJson(response, 200, { ok: true, data });
    return true;
  }
  if (target !== updateApplyPath || method !== 'POST' || updates?.mode !== 'self_update') return false;
  if (!eligible) throw new DesignError('forbidden', 'Only the installation administrator can update Helpra Design.');
  const parsed = updateApplyInputSchema.safeParse(await body());
  if (!parsed.success) throw new DesignError('invalid_input', 'An exact release version is required.');
  const { version } = parsed.data;
  try {
    const data = await updates.apply(version);
    sendJson(response, 202, { ok: true, data });
  } catch (error) {
    if (!(error instanceof DesignError) || error.code !== 'update_conflict' ||
        !updateSlotConflictDetails.safeParse(error.details).success) throw error;
    sendJson(response, 409, { ok: false, error: { code: 'update_conflict', details: { reason: unverifiedUpdateSlot },
      message: `Could not verify the installation of version ${version}. Restart the service and try again. If the error persists, stop all instances and move the inactive folder for this version out of application-updates in this instance's state directory.`,
    } });
  }
  return true;
}
