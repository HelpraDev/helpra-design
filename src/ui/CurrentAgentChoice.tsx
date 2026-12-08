import { Selectable } from '@helpra/ui/primitives';
import type { AgentDelivery } from './AgentTargetPicker.js';
import { agentDeliveryCopy } from './agentDeliveryCopy.js';
import { Icon } from './primitives.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';

export function CurrentAgentChoice({ delivery, connection, onChoose }: {
  delivery: AgentDelivery;
  connection?: boolean;
  onChoose(action: () => Promise<void>): void;
}) {
  const { language } = useWorkbenchLanguage();
  const copy = agentDeliveryCopy[language];
  const current = delivery.current;
  if (!current) return null;
  const label = current.label ? copy.current + ' · ' + current.label : copy.current;
  const unavailable = !current.label && !delivery.targets.some(target => target.providerId === 'orca' && target.selectable)
    ? copy.currentUnavailable : undefined;
  const className = connection ? 'connection-picker-choice' : 'ide-picker-option';
  return (
    <Selectable variant="choice" type="button" role="radio" ariaMode="checked" selected={current.selected}
      disabled={delivery.selecting} aria-label={label} aria-description={unavailable}
      className={className + ' current-agent-choice'} onSelect={() => onChoose(current.select)}>
      <span className="current-agent-copy">
        <span>{label}</span>
        {unavailable && <small>{unavailable}</small>}
      </span>
      <span className="current-agent-check" aria-hidden="true">{current.selected && <Icon name="check" size={14} />}</span>
    </Selectable>
  );
}
