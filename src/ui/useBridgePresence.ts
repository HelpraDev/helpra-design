import { useCallback } from 'react';
import { bridgePath, bridgePresenceSchema, type BridgePresence } from '../contracts/bridge.js';
import type { DesignClient } from './api.js';
import { useEditorSignal } from './external/editor-events.js';
import { useCachedResource } from './external/resource-cache.js';

export function useBridgePresence(client?: DesignClient) {
  const version = useEditorSignal(client, state => state?.bridge);
  const read = useCallback((signal: AbortSignal): Promise<BridgePresence> => client
    ? client.requestJson(bridgePath + '/presence', { method: 'GET', signal }, bridgePresenceSchema)
    : Promise.reject(new Error('Bridge client is unavailable')), [client]);
  const result = useCachedResource(client && version ? 'bridge:presence' : undefined, bridgePresenceSchema, read, version);
  return result.data ?? (result.lastFailure ? null : undefined);
}
