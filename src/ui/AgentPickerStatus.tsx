import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AgentPickerSubview } from './AgentPickerSubview.js';
import { agentDeliveryCopy } from './agentDeliveryCopy.js';
import { Icon, IconButton } from './primitives.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';

type PickerNotices = {
  warning?: string;
  messages: readonly (string | false | undefined)[];
};

function statusMessages({ warning, messages }: PickerNotices) {
  return [warning, ...messages].filter((message): message is string => Boolean(message));
}

export function AgentPickerStatus({ notices, action, onDetails }: {
  notices: PickerNotices; action?: ReactNode; onDetails(): void;
}) {
  const { language } = useWorkbenchLanguage();
  const messages = statusMessages(notices);
  const summary = messages[0];
  const ref = useRef<HTMLParagraphElement>(null);
  const [truncated, setTruncated] = useState(false);
  useLayoutEffect(() => {
    const text = ref.current;
    if (!text) return;
    const measure = () => {
      const range = text.ownerDocument.createRange();
      range.selectNodeContents(text);
      setTruncated(range.getBoundingClientRect().width > text.getBoundingClientRect().width);
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(text);
    return () => resize.disconnect();
  }, [summary]);
  if (!summary) return action;
  const label = agentDeliveryCopy[language].statusDetails;
  return <div className="agent-picker-status">
    <div className="agent-picker-status-copy" role="status">
      <p ref={ref} className="agent-picker-status-text agent-picker-hint"
        data-discovery-warning={notices.warning ? '' : undefined}>{summary}</p>
    </div>
    {(messages.length > 1 || truncated) && <IconButton size="sm" type="button" aria-label={label}
      data-picker-status-details="" data-tooltip={label} onClick={onDetails} icon={<Icon name="info" size={16} />} />}
    {action}
  </div>;
}

export function AgentPickerStatusDetails({ notices, onBack }: { notices: PickerNotices; onBack(): void }) {
  const { language } = useWorkbenchLanguage();
  const label = agentDeliveryCopy[language].statusDetails;
  return <AgentPickerSubview title={label} initialFocus=".agent-picker-details-scroll" onBack={onBack}>
    <div className="agent-picker-details-scroll" role="region" aria-label={label} tabIndex={0}>
      <div className="agent-picker-details-text">
        {statusMessages(notices).map(notice => <p key={notice}>{notice}</p>)}
      </div>
    </div>
  </AgentPickerSubview>;
}
