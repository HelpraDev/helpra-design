import { SearchField } from '@helpra/ui/primitives';
import { useRef, useState } from 'react';
import type { AgentTarget } from '../contracts/agent-providers.js';
import { agentDeliveryCopy } from './agentDeliveryCopy.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';

export const agentSearchThreshold = 6;

export function usePickerSearch(eligible: boolean) {
  const [search, setSearch] = useState('');
  const [shown, setShown] = useState(false);
  if (eligible && !shown) setShown(true);
  return { search, setSearch, showSearch: eligible || shown || Boolean(search) };
}

export function filterAgentTargets(
  choices: readonly AgentTarget[], search: string, displayText?: (target: AgentTarget) => string,
): AgentTarget[] {
  const words = search.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  return choices.filter(target => {
    const { label, targetRef, branch, project } = target;
    const text = [label, targetRef, branch, project.label, displayText?.(target)].join(' ').toLocaleLowerCase();
    return words.every(word => text.includes(word));
  });
}

export function AgentTargetSearch({ value, onChange }: { value: string; onChange(value: string): void }) {
  const { language } = useWorkbenchLanguage();
  const { search, clearSearch } = agentDeliveryCopy[language];
  const input = useRef<HTMLInputElement>(null);
  return <SearchField ref={input} containerClassName="agent-picker-search" className="agent-picker-input"
    aria-label={search} placeholder={search} value={value} onValueChange={onChange} clearLabel={clearSearch}
    onClear={() => { onChange(''); input.current?.focus(); }} />;
}
