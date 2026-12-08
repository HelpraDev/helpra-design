import { Checkbox } from '@helpra/ui/primitives';
import { AgentTargetPicker, type AgentDelivery } from './AgentTargetPicker.js';
import { agentDeliveryCopy } from './agentDeliveryCopy.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';

export function AgentDeliveryControl({ delivery }: { delivery: AgentDelivery }) {
  const { language } = useWorkbenchLanguage();
  const copy = agentDeliveryCopy[language];
  const disabled = !delivery.target?.selectable || delivery.data.selectionState === 'stale' || delivery.selecting;
  return (
    <div className="agent-delivery-controls">
      <div className="agent-delivery-check">
        <Checkbox label={copy.send} checked={delivery.checked} disabled={disabled}
          onChange={event => { void Promise.resolve(delivery.setRequested(event.target.checked)).catch(() => undefined); }} />
      </div>
      {(delivery.available || delivery.t3 || delivery.orcaDiscoveryIncomplete || delivery.data.selectionState === 'stale') && <AgentTargetPicker delivery={delivery} />}
    </div>
  );
}
