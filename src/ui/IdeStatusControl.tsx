import { activeIdeProviders, ideProvider } from '../shared/ide-selection.js';
import { AgentPopover } from './AgentPopover.js';
import { BridgeConnectionHelp, bridgeCopy } from './BridgeConnectionHelp.js';
import { ConnectionPicker } from './ConnectionPicker.js';
import { useAgentDelivery } from './agentDelivery.js';
import { agentDeliveryCopy, providerLabel } from './agentDeliveryCopy.js';
import type { DesignClient } from './api.js';
import { useCanvasSurface } from './external/canvas-surface.js';
import { useBridgePresence } from './useBridgePresence.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';

export function IdeStatusControl({ client, workingCopyId }: { client: DesignClient; workingCopyId: string }) {
  const { language } = useWorkbenchLanguage();
  const { visible } = useCanvasSurface();
  const copy = agentDeliveryCopy[language];
  const bridge = bridgeCopy[language];
  const personal = client.identity?.mode === 'external';
  const presence = useBridgePresence(personal && visible ? client : undefined);
  const delivery = useAgentDelivery(client, workingCopyId, visible && (!personal || presence?.connected === true));
  const detected = activeIdeProviders(delivery.connectedTargets);
  for (const provider of delivery.data.providers) {
    const id = provider.providerId;
    if ((id === 'orca' || id === 't3code') && (provider.runtimeDetected || provider.state === 'no_threads') &&
      !detected.includes(id)) detected.push(id);
  }
  const confirmed = delivery.target?.selectable ? ideProvider(delivery.target) : undefined;
  const connected = detected.length > 0 || delivery.available;
  const loading = personal && (presence === undefined || Boolean(presence?.connected && !delivery.protocol));
  const offline = !loading && !connected && (!personal || !presence?.connected);
  const command = offline ? personal ? 'helpra-design bridge --origin ' + (presence?.origin ?? client.origin) : 'helpra-design bridge' : undefined;
  const status = connected ? 'detected' : loading ? 'loading' : 'none';
  const label = confirmed ? copy.activeIde + ': ' + providerLabel(confirmed)
    : loading ? bridge.loading : offline ? bridge.offline : connected ? copy.connectionPicker : copy.noActive;
  const tooltip = delivery.current?.selected && delivery.current.label
    ? [copy.current, delivery.target?.label ?? delivery.current.label].join(' · ')
    : delivery.local && delivery.target?.providerId === 'orca' ? delivery.target.label : label;
  const tone = status === 'none' ? 'offline' : status;

  return <AgentPopover label={label} title={copy.connectionPicker} tooltip={tooltip} status={status} connectionHelp={Boolean(command)} connectionPicker
    triggerContent={<span className={'service-dot ' + tone} aria-hidden="true" />}>
    {() => <>
      <ConnectionPicker delivery={delivery} empty={loading ? bridge.loading : connected ? copy.noAgents : copy.noActive} />
      {command && <BridgeConnectionHelp command={command} />}
    </>}
  </AgentPopover>;
}
