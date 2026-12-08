import { useEffect, useState } from 'react';
import { isNewerRelease, updateApplyPath, updateApplyResultSchema, updateStatusPath, updateStatusSchema, type UpdateStatus } from '../contracts/application-update.js';
import type { DesignClient } from './api.js';
import { ApiError } from './ApiError.js';
import { saveCanvasViewBeforeUpdate } from './useCanvasUiState.js';

const statusIntervalMs = 60_000;
const requestTimeoutMs = 8000;
const updateTimeoutMs = 240_000;
const recheckIntervalMs = 1000;

function status(client: DesignClient, signal: AbortSignal): Promise<UpdateStatus> {
  return client.requestJson(updateStatusPath, { method: 'GET', signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]) }, updateStatusSchema);
}

export function useApplicationUpdateStatus(client: DesignClient): UpdateStatus | undefined {
  const [report, setReport] = useState<UpdateStatus>();
  useEffect(() => {
    const controller = new AbortController();
    let checking = false;
    function check() {
      if (checking || document.visibilityState === 'hidden') return;
      checking = true;
      void status(client, controller.signal).then(value => {
        if (!controller.signal.aborted) setReport(value);
      }).catch(() => { /* Offline checks keep the last verified offer. */ }).finally(() => { checking = false; });
    }
    check();
    const timer = setInterval(check, statusIntervalMs);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
      controller.abort();
    };
  }, [client]);
  return report;
}

function delay(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, recheckIntervalMs);
    function cancel() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener('abort', cancel, { once: true });
  });
}

export async function installApplicationUpdate(client: DesignClient, version: string, cancel: AbortSignal): Promise<void> {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(updateTimeoutMs)]);
  await saveCanvasViewBeforeUpdate(AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]));
  try {
    await client.requestJson(updateApplyPath, {
      method: 'POST', body: { version }, signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
    }, updateApplyResultSchema);
  } catch (error) {
    // The listener can drain after accepting before the acknowledgement arrives.
    if (!(error instanceof ApiError) || error.status !== undefined) throw error;
  }
  for (;;) {
    await delay(signal);
    const next = await status(client, signal).catch(() => undefined);
    if (!next) continue;
    if (next.currentVersion === version || isNewerRelease(next.currentVersion, version)) return;
    if (next.phase !== 'updating') throw new Error('The application update did not complete.');
  }
}

export function hasActiveUpdateDraft(): boolean {
  const focus = document.activeElement;
  if (focus?.matches('textarea, input:not([readonly], [type="button"], [type="checkbox"], [type="radio"]), [contenteditable="true"], .play-mode iframe')) return true;
  if (document.querySelector('[data-update-draft]:not([inert] *), .canvas-task-composer:not([inert] *)')) return true;
  return Array.from(document.querySelectorAll<HTMLTextAreaElement>('.canvas-thread-popup:not([inert] *) textarea'))
    .some(input => input.value.trim().length > 0 && input.getClientRects().length > 0);
}
