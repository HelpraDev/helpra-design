import { Button as UiButton } from "@helpra/ui/primitives";
import { useEffect, useState } from 'react';
import { t3ThreadIdFromRef, type AgentProviderId, type AgentTarget } from '../contracts/agent-providers.js';
import { agentTargetIdentity, sameAgentTarget } from '../shared/agent-dispatch.js';
import { ideProvider } from '../shared/ide-selection.js';
import type { useAgentDelivery } from './agentDelivery.js';
import { agentDeliveryCopy, providerLabel } from './agentDeliveryCopy.js';
import { agentTargetLabels, connectionTargetPresentation } from './agentTargetLabels.js';
import { ConnectionPicker } from './ConnectionPicker.js';
import { CurrentAgentChoice } from './CurrentAgentChoice.js';
import { T3TargetBinding, useT3TargetBinding } from './T3TargetBinding.js';
import { MotionTabPanel } from './MotionSelection.js';
import { SlidingRail } from './SlidingRail.js';
import { AgentPopover } from './AgentPopover.js';
import { AgentPickerList } from './AgentPickerList.js';
import { AgentPickerStatus, AgentPickerStatusDetails } from './AgentPickerStatus.js';
import { AgentPickerSubview, useAgentPickerSubview } from './AgentPickerSubview.js';
import { AgentTargetSearch, agentSearchThreshold, filterAgentTargets, usePickerSearch } from './AgentTargetSearch.js';
import { IconButton, Icon, Notice } from './primitives.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';

export type AgentDelivery = ReturnType<typeof useAgentDelivery>;

function TargetChoices({ delivery, choices, labels, onChoose }: {
  delivery: AgentDelivery; choices: AgentTarget[]; labels: ReturnType<typeof agentTargetLabels>; onChoose(action: () => Promise<void>): void;
}) {
  const { language } = useWorkbenchLanguage();
  const copy = agentDeliveryCopy[language];
  return (
    <AgentPickerList className="ide-picker-list" label={copy.choose}>
      <CurrentAgentChoice delivery={delivery} onChoose={onChoose} />
      {choices.map(target => {
        const t3 = target.providerId === 't3code';
        const localOrca = target.providerId === 'orca' && target.transport === 'local-cli';
        const checked = !delivery.current?.selected && sameAgentTarget(delivery.target, target);
        const id = agentTargetIdentity(target);
        const label = labels.get(id);
        return (
          <UiButton variant="ghost" size="sm" key={id} type="button" role="radio" aria-checked={checked}
            className={'ide-picker-option' + (checked ? ' selected' : '')} disabled={delivery.selecting || !target.selectable}
            data-tooltip={label?.installation ? label.tooltip : undefined} onClick={() => onChoose(() => delivery.select(target))}>
            <span className="ide-picker-option-copy" data-orca-recipient={localOrca || undefined}>
              <strong>{t3 || localOrca ? label?.name ?? target.label : providerLabel(target.providerId, target.instanceId)}</strong>
              {t3
                ? <>
                    <small>{copy.states[target.state]} · {copy.project} {target.project.label}</small>
                    <small>{t3ThreadIdFromRef(target.targetRef)} · {target.branch || (target.environment.locality === 'same-host' ? copy.local : copy.unsure)}</small>
                  </>
                : localOrca
                  ? <small>{target.project.label}</small>
                  : target.providerId !== 'webhook' && <small>{label?.name ?? target.label}</small>}
              {target.transport === 'personal-bridge' && <small>{target.environment.label}</small>}
            </span>
            {checked && <Icon name="check" size={14} />}
          </UiButton>
        );
      })}
    </AgentPickerList>
  );
}

function PickerContent({ delivery, close }: { delivery: AgentDelivery; close(): void }) {
  const { language } = useWorkbenchLanguage();
  const copy = agentDeliveryCopy[language];
  const [group, setGroup] = useState<AgentProviderId>();
  const [error, setError] = useState(false);
  const { watchPicker } = delivery;
  useEffect(() => watchPicker?.(), [watchPicker]);
  const binding = useT3TargetBinding(delivery, close);
  const groupOf = (target: AgentTarget) => ideProvider(target) ?? target.providerId;
  const groups = [...new Set(delivery.targets.map(groupOf))];
  if (delivery.orcaDiscoveryIncomplete && !groups.includes('orca')) groups.push('orca');
  if (delivery.t3 && !groups.includes('t3code')) groups.push('t3code');
  const fallback = delivery.target && groupOf(delivery.target);
  const current = group ?? fallback ?? groups[0];
  const subview = useAgentPickerSubview(current === 't3code' && binding.open);
  const choices = delivery.targets.filter(item => current === groupOf(item));
  const { search, setSearch, showSearch } = usePickerSearch(choices.length >= (current === 't3code' ? 2 : agentSearchThreshold));
  const filtered = filterAgentTargets(choices, search);
  const retryOrca = current === 'orca' && delivery.orcaDiscoveryIncomplete;
  const run = (action: Promise<unknown>) => {
    binding.clearError();
    setError(false);
    void action.then(close, () => setError(true));
  };
  const notices = {
    warning: delivery.orcaDiscoveryIncomplete ? copy.orcaDiscoveryIncomplete : undefined,
    messages: [
      delivery.data.selectionState === 'stale' && [delivery.data.selectedLabel, copy.unavailable].filter(Boolean).join(' · '),
      current === 't3code' && delivery.t3 && copy.discovery[delivery.t3.state],
    ],
  };
  const form = <T3TargetBinding binding={binding} selecting={delivery.selecting} onBind={id => { setError(false); binding.submit(id); }} />;
  const feedback = (error || current === 't3code' && binding.open && binding.failed) && <Notice error>{copy.selectError}</Notice>;
  if (subview.view === 'details') return <AgentPickerStatusDetails notices={notices} onBack={subview.back} />;
  if (subview.view === 'binding') return <AgentPickerSubview title={copy.rebind} initialFocus="input" onBack={() => {
    binding.dismiss(); setError(false); subview.back();
  }}>
    {form}{feedback}
  </AgentPickerSubview>;
  return (
    <>
      <div>
        {groups.length > 1 && (
          <SlidingRail className="agent-provider-tabs" role="group" aria-label={copy.provider}>
            {groups.map(id => (
              <UiButton variant="ghost" size="sm" key={id} type="button" aria-pressed={id === current}
                onClick={() => { if (id !== current) binding.reset(); setGroup(id); setSearch(''); setError(false); }}>
                {providerLabel(id)}
              </UiButton>
            ))}
          </SlidingRail>
        )}
        {(current === 't3code' || showSearch) && (
          <div className="agent-picker-toolbar">
            {showSearch && <AgentTargetSearch value={search} onChange={setSearch} />}
            {current === 't3code' && <IconButton size="sm" type="button" className="agent-picker-refresh"
              data-tooltip={copy.refresh} aria-label={copy.refresh} onClick={() => void delivery.refresh()} icon={<Icon name="refresh" size={14} />} />}
          </div>
        )}
      </div>
      <MotionTabPanel className="agent-provider-panel" panel={current ?? ''} animateHeight={false}>
        <AgentPickerStatus notices={notices} onDetails={subview.openDetails} action={retryOrca && <IconButton size="sm"
          aria-label={copy.refresh} data-tooltip={copy.refresh} onClick={() => void delivery.refresh(true)} icon={<Icon name="refresh" size={14} />} />} />
        {current === 't3code' && (delivery.t3?.state === 'not_installed' || delivery.t3?.state === 'unsupported_cli') && (
          <a className="agent-picker-hint agent-picker-help" href="https://github.com/pingdotgg/t3code/blob/v0.1.13/docs/user/install.md"
            target="_blank" rel="noreferrer">{copy.setup}</a>
        )}
        {!filtered.length && choices.length > 0 && <p className="agent-picker-hint">{copy.empty}</p>}
        {current === undefined && <p className="agent-picker-hint">{copy.idle}</p>}
        <TargetChoices key={current} delivery={delivery} choices={filtered} labels={agentTargetLabels(choices)} onChoose={action => run(action())} />
        {current === 't3code' && form}
        {feedback}
      </MotionTabPanel>
    </>
  );
}

export function AgentTargetPicker({ delivery, compact, dot, disabled }: {
  delivery: AgentDelivery; compact?: boolean; dot?: boolean; disabled?: boolean;
}) {
  const { language } = useWorkbenchLanguage();
  const copy = agentDeliveryCopy[language];
  const name = delivery.target ? providerLabel(delivery.target.providerId, delivery.target.instanceId) : '';
  const choose = delivery.personal || delivery.hasT3 || (delivery.available || delivery.orcaDiscoveryIncomplete) && !delivery.target;
  const label = (choose || compact || dot) ? copy.choose : delivery.targets.some(item => item.providerId === 'webhook') ? copy.channel : copy.ide;
  const remembered = delivery.data.selectedTarget;
  const stale = delivery.data.selectionState === 'stale' && remembered && delivery.data.selectedLabel
    ? providerLabel(remembered.providerId, remembered.instanceId) + ' · ' + delivery.data.selectedLabel : '';
  const multipleOrcaChats = delivery.target && ideProvider(delivery.target) === 'orca' &&
    delivery.targets.filter(target => ideProvider(target) === 'orca').length > 1;
  const target = delivery.target;
  const agentName = multipleOrcaChats && target
    ? agentTargetLabels(delivery.targets.filter(item => ideProvider(item) === 'orca')).get(agentTargetIdentity(target))?.name ?? target.label
    : target?.label;
  const text = delivery.target && (compact || delivery.personal || delivery.target.providerId === 't3code' || multipleOrcaChats)
    ? name + ' · ' + agentName : name || stale || (choose ? copy.choose : copy.idle);
  const dotTarget = dot && target?.selectable ? connectionTargetPresentation(target) : undefined;
  const dotTooltip = delivery.available ? dotTarget?.name ?? copy.choose : copy.notConnected;
  return (
    <AgentPopover label={label} tooltip={dot ? dotTooltip : text} compact={compact} dot={dot} connectionPicker={dot} disabled={disabled}
      triggerContent={dot ? <span className={`service-dot ${delivery.available ? 'detected' : 'offline'}`} aria-hidden="true" /> : <>
      {compact && delivery.target?.selectable && <span className="canvas-task-recipient-dot" aria-hidden="true" />}
      <span className="agent-target-label">{text}</span>
      {(!compact || !delivery.target) && <span className="chooser-chevron"><Icon name="arrow" size={11} /></span>}
    </>}>
      {close => dot
        ? <ConnectionPicker delivery={delivery} empty={delivery.available ? copy.noAgents : copy.notConnected} onSelect={close} />
        : <PickerContent delivery={delivery} close={close} />}
    </AgentPopover>
  );
}
