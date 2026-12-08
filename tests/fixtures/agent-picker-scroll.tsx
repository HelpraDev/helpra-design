import '@helpra/ui/tokens.css';
import '@helpra/ui/styles.css';
import '../../src/ui/scrollbars.css';
import '../../src/ui/scroll-fade.css';
import '../../src/ui/home-oss.css';
import '../../src/ui/shell.css';
import '../../src/ui/styles.css';
import '../../src/ui/ui-motion.css';
import '../../src/ui/header-canon.css';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { AgentTarget } from '../../src/contracts/agent-providers.js';
import { emptyDeliveryState } from '../../src/ui/agentDeliveryStore.js';
import { AgentPopover } from '../../src/ui/AgentPopover.js';
import { AgentTargetPicker, type AgentDelivery } from '../../src/ui/AgentTargetPicker.js';
import { ConnectionPicker } from '../../src/ui/ConnectionPicker.js';
import { setLanguage } from '../../src/ui/workbenchI18n.js';

const agents: AgentTarget[] = Array.from({ length: 20 }, (_, index) => ({
  providerId: 't3code', instanceId: 'fixture', targetRef: 't3code:thread:review-' + index,
  label: 'Design review ' + index,
  project: { label: 'Fixture', match: 'exact' }, environment: { label: 'Fixture', locality: 'same-host' }, transport: 'local-cli',
  state: 'ready', selectable: true, capabilities: { mode: 'push', imageModes: ['local-path'], idempotentDispatch: false, receiptLookup: false },
}));

function Fixture() {
  const scenario = document.body.dataset.scenario;
  const supportsBinding = scenario !== 'orca';
  const [targets, setTargets] = useState(scenario === 'grow' ? agents.slice(0, 1) : agents);
  useEffect(() => {
    const shorten = () => setTargets(agents.slice(0, 1));
    const restore = () => setTargets(agents);
    window.addEventListener('fixture-shorten-agents', shorten);
    window.addEventListener('fixture-restore-agents', restore);
    return () => {
      window.removeEventListener('fixture-shorten-agents', shorten);
      window.removeEventListener('fixture-restore-agents', restore);
    };
  }, []);
  const choices: AgentTarget[] = supportsBinding ? targets : targets.map((target, index) => ({
    ...target, providerId: 'orca', targetRef: 'orca_session_id:review-' + index,
  }));
  const delivery: AgentDelivery = {
    ...emptyDeliveryState, protocol: 2, sessionIde: 'auto', targets: choices, connectedTargets: choices,
    target: !supportsBinding ? undefined : scenario === 'last-checked' ? choices.at(-1) : choices[0],
    t3: supportsBinding ? { providerId: 't3code', state: 'ready' } : undefined,
    hasT3: supportsBinding, selecting: false, available: true, checked: true,
    local: true, personal: false, orcaDiscoveryIncomplete: false, current: undefined, followCurrent: undefined, watchPicker: undefined,
    prepareSend: () => undefined, refresh: () => undefined, setRequested: () => undefined,
    select: async () => {}, bind: async () => {},
  };
  return <>
    <AgentPopover label="Header picker" triggerContent="Header picker" status="detected" connectionPicker>
      {() => <ConnectionPicker delivery={delivery} empty="No agents" />}
    </AgentPopover>
    <div id="comment"><AgentTargetPicker delivery={delivery} dot /></div>
    <div id="grouped"><AgentTargetPicker delivery={delivery} /></div>
  </>;
}

setLanguage('en');
createRoot(document.body).render(<Fixture />);
