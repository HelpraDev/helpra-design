import { Input } from '@helpra/ui/primitives';
import { useLayoutEffect, useRef, useState } from 'react';
import type { AgentDelivery } from './AgentTargetPicker.js';
import { agentDeliveryCopy } from './agentDeliveryCopy.js';
import { Button } from './primitives.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';

export function useT3TargetBinding(delivery: AgentDelivery, onSuccess?: () => void) {
  const [requested, setRequested] = useState<boolean>();
  const [threadId, setThreadId] = useState('');
  const [failed, setFailed] = useState(false);
  const attempt = useRef(0);
  const state = delivery.t3?.state;
  const available = !delivery.personal && (state === 'project_unbound' || state === 'no_threads' || state === 'ready');
  const open = available && (requested ?? state === 'project_unbound');
  useLayoutEffect(() => () => { attempt.current += 1; }, []);
  const reset = (requested?: boolean) => {
    attempt.current += 1;
    setRequested(requested);
    setThreadId('');
    setFailed(false);
  };
  const submit = (id: string) => {
    const submitted = ++attempt.current;
    setFailed(false);
    void delivery.bind(id).then(() => {
      if (attempt.current === submitted) onSuccess?.();
    }, () => {
      if (attempt.current === submitted) setFailed(true);
    });
  };
  return {
    available, open, threadId, setThreadId, failed, submit,
    clearError: () => setFailed(false), show: () => setRequested(true), dismiss: () => reset(false), reset: () => reset(),
  };
}

export function T3TargetBinding({ binding, selecting, onBind }: {
  binding: ReturnType<typeof useT3TargetBinding>; selecting: boolean; onBind(threadId: string): void;
}) {
  const { language } = useWorkbenchLanguage();
  const copy = agentDeliveryCopy[language];
  const form = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const shouldRestoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (!binding.open || !binding.failed || !shouldRestoreFocus.current) return;
    shouldRestoreFocus.current = false;
    const field = input.current;
    if (field && field.ownerDocument.activeElement === field.ownerDocument.body) field.focus({ preventScroll: true });
  }, [binding.failed, binding.open]);
  if (!binding.available) return null;
  if (!binding.open) {
    return <Button variant="ghost" className="agent-picker-bind-open" onClick={binding.show}>{copy.changeBinding}</Button>;
  }
  const id = binding.threadId.trim();
  const submit = () => {
    if (!id || selecting) return;
    const element = form.current;
    shouldRestoreFocus.current = Boolean(element?.contains(element.ownerDocument.activeElement));
    onBind(id);
  };
  return <div className="agent-picker-bind" ref={form}>
    <Input ref={input} containerClassName="design-inline-field" className="agent-picker-input" aria-label={copy.threadId} placeholder={copy.threadId}
      value={binding.threadId} maxLength={200} onChange={event => binding.setThreadId(event.target.value)}
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        submit();
      }} />
    <Button variant="primary" disabled={!id || selecting} onClick={submit}>{copy.link}</Button>
  </div>;
}
