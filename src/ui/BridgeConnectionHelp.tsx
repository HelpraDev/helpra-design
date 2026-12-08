import { useState } from 'react';
import { Button } from './primitives.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';

export const bridgeCopy = {
  en: {
    offline: 'No IDE connected', loading: 'Checking IDE connection…',
    description: 'Connect the local bridge to send comments to an agent.',
    copy: 'Copy command', copied: 'Command copied', copyError: 'Select and copy the command manually.',
  },
  ru: {
    offline: 'IDE не подключена', loading: 'Проверяем подключение IDE…',
    description: 'Подключите локальный мост, чтобы отправлять комментарии агенту.',
    copy: 'Копировать команду', copied: 'Команда скопирована', copyError: 'Выделите и скопируйте команду вручную.',
  },
} as const;

export function BridgeConnectionHelp({ command }: { command: string }) {
  const { language } = useWorkbenchLanguage();
  const copy = bridgeCopy[language];
  const [feedback, setFeedback] = useState<'copied' | 'copyError'>();
  async function copyCommand() {
    try { await navigator.clipboard.writeText(command); setFeedback('copied'); }
    catch { setFeedback('copyError'); }
  }
  return <div className="ide-bridge-help">
    <p className="agent-picker-hint">{copy.description}</p>
    <div className="ide-bridge-command">
      <code>{command}</code>
      <Button icon="copy" aria-label={copy.copy} onClick={() => void copyCommand()} />
    </div>
    <div className="ide-bridge-feedback" role="status">{feedback && copy[feedback]}</div>
  </div>;
}
