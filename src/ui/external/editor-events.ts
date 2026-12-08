import { useCallback, useSyncExternalStore } from 'react';
import { externalEditorEventSchema, type ExternalEditorEvent, type ExternalEditorState } from '../../contracts/external-editor-events.js';
import type { DesignClient } from '../api.js';

export class ExternalEditorSignals {
  private readonly listeners = new Set<() => void>();
  private value?: ExternalEditorState;
  private unavailable?: string;

  snapshot = () => this.value;
  lost = () => this.unavailable;
  clearUnavailable(): void {
    this.unavailable = undefined;
    for (const listener of this.listeners) listener();
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  publish(event: ExternalEditorEvent): void {
    if (event.type === 'external-state') this.value = event;
    else if (event.type === 'project-unavailable') {
      this.unavailable = event.workingCopyId;
      this.value = undefined;
    } else return;
    for (const listener of this.listeners) listener();
  }
}

const empty = () => undefined;
const idle = () => () => undefined;

export function useEditorSignal<T>(client: DesignClient | undefined, select: (state: ExternalEditorState | undefined) => T): T {
  const signals = client?.externalEvents;
  const read = useCallback(() => select(signals?.snapshot()), [signals, select]);
  return useSyncExternalStore(signals?.subscribe ?? idle, read);
}

export function useProjectUnavailable(client: DesignClient): string | undefined {
  return useSyncExternalStore(client.externalEvents?.subscribe ?? idle, client.externalEvents?.lost ?? empty);
}

export function connectExternalEvents(client: DesignClient, workingCopyId: string | undefined, onEvent: (event: ExternalEditorEvent) => void): () => void {
  let finished = false;
  return client.watch(workingCopyId, raw => {
    if (finished) return;
    const result = externalEditorEventSchema.safeParse(raw);
    if (!result.success) return;
    const event = result.data;
    if (event.type === 'session-ended' || event.type === 'project-unavailable') finished = true;
    if (event.type === 'session-ended') client.sessionProblem?.('expired');
    if (event.type === 'session-changed') client.sessionProblem?.('changed');
    client.externalEvents?.publish(event);
    onEvent(event);
  }, () => undefined);
}
