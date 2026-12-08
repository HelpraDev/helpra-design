import { Selectable } from '@helpra/ui/primitives';
import { useEffect, useState } from 'react';
import { agentTargetIdentity, sameAgentTarget } from '../shared/agent-dispatch.js';
import { agentDeliveryCopy } from './agentDeliveryCopy.js';
import { agentTargetLabels, connectionTargetPresentation } from './agentTargetLabels.js';
import { AgentPickerList } from './AgentPickerList.js';
import { AgentPickerStatus, AgentPickerStatusDetails } from './AgentPickerStatus.js';
import { AgentPickerSubview, useAgentPickerSubview } from './AgentPickerSubview.js';
import { AgentTargetSearch, agentSearchThreshold, filterAgentTargets, usePickerSearch } from './AgentTargetSearch.js';
import type { AgentDelivery } from './AgentTargetPicker.js';
import { CurrentAgentChoice } from './CurrentAgentChoice.js';
import { Icon, IconButton } from './primitives.js';
import { T3TargetBinding, useT3TargetBinding } from './T3TargetBinding.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';
import './connection-picker.css';

export function ConnectionPicker({ delivery, empty, onSelect }: {
  delivery: AgentDelivery;
  empty: string;
  onSelect?: () => void;
}) {
  const { language } = useWorkbenchLanguage();
  const copy = agentDeliveryCopy[language];
  const [error, setError] = useState(false);
  const binding = useT3TargetBinding(delivery, onSelect);
  const subview = useAgentPickerSubview(binding.open);
  const { watchPicker } = delivery;
  useEffect(() => watchPicker?.(), [watchPicker]);
  const choices = delivery.targets.filter(target => target.selectable);
  const labels = agentTargetLabels(choices);
  const { search, setSearch, showSearch } = usePickerSearch(
    choices.length >= agentSearchThreshold || choices.filter(target => target.providerId === 't3code').length > 1,
  );
  const presentation = (target: (typeof choices)[number]) =>
    connectionTargetPresentation(target, labels.get(agentTargetIdentity(target)));
  const rows = filterAgentTargets(choices, search, target => presentation(target).tooltip);
  const choose = (action: () => Promise<unknown>) => {
    binding.clearError();
    setError(false);
    void action().then(onSelect, () => setError(true));
  };
  const t3Status = delivery.t3?.state;
  const retryDiscovery = delivery.orcaDiscoveryIncomplete || t3Status === 'runtime_unavailable' || t3Status === 'discovery_failed';
  const notices = {
    warning: delivery.orcaDiscoveryIncomplete ? copy.orcaDiscoveryIncomplete : undefined,
    messages: [
      delivery.data.selectionState === 'stale' && !delivery.target &&
        [delivery.data.selectedLabel, copy.unavailable].filter(Boolean).join(' · '),
      t3Status && t3Status !== 'not_installed' && copy.discovery[t3Status],
    ],
  };
  const form = <T3TargetBinding binding={binding} selecting={delivery.selecting} onBind={id => { setError(false); binding.submit(id); }} />;
  const feedback = (error || binding.open && binding.failed) && <p className="agent-picker-hint" role="alert">{copy.selectError}</p>;
  if (subview.view === 'details') return <AgentPickerStatusDetails notices={notices} onBack={subview.back} />;
  if (subview.view === 'binding') return <AgentPickerSubview title={copy.rebind} initialFocus="input" onBack={() => {
    binding.dismiss(); setError(false); subview.back();
  }}>
    {form}{feedback}
  </AgentPickerSubview>;
  return <>
    <section className="connection-picker-section">
      <div className="connection-picker-label">{copy.connectionAgent}</div>
      {showSearch && <AgentTargetSearch value={search} onChange={setSearch} />}
      <AgentPickerList className="connection-picker-choices" label={copy.connectionAgent}>
        <CurrentAgentChoice delivery={delivery} connection onChoose={choose} />
        {rows.map(target => {
          const key = agentTargetIdentity(target);
          const { name, tooltip, installation } = presentation(target);
          const checked = !delivery.current?.selected && sameAgentTarget(delivery.target, target);
          return <Selectable key={key} variant="choice" type="button" className="connection-picker-choice" role="radio"
            ariaMode="checked" selected={checked} aria-description={copy.states[target.state]} data-tooltip={tooltip}
            disabled={delivery.selecting}
            onSelect={() => choose(() => delivery.select(target))}>
            <span className="connection-picker-dot" data-state={target.state} aria-hidden="true" />
            <span className="connection-picker-identity">
              <span className="connection-picker-name">{name}</span>
              {installation && <span className="connection-picker-installation">{' · ' + installation}</span>}
            </span>
            <span className="connection-picker-check" aria-hidden="true">{checked && <Icon name="check" size={14} />}</span>
          </Selectable>;
        })}
      </AgentPickerList>
      {!rows.length && <p className="agent-picker-hint">{choices.length ? copy.empty : empty}</p>}
    </section>
    <AgentPickerStatus notices={notices} onDetails={subview.openDetails} action={retryDiscovery && <IconButton size="sm"
      aria-label={copy.refresh} data-tooltip={copy.refresh} onClick={() => void delivery.refresh(true)} icon={<Icon name="refresh" size={14} />} />} />
    {t3Status === 'unsupported_cli' && <a className="agent-picker-hint agent-picker-help"
      href="https://github.com/pingdotgg/t3code/blob/v0.1.13/docs/user/install.md" target="_blank" rel="noreferrer">{copy.setup}</a>}
    {form}
    {feedback}
  </>;
}
