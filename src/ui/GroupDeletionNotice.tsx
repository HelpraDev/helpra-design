import { useEffect, useState } from 'react';
import { screenCount } from './CanvasSelectionOutline.js';
import { localized } from './localizedCopy.js';
import { Button } from './primitives.js';
import { Toast } from './Toaster.js';
import type { useArtboardCommands } from './useArtboardCommands.js';

export function GroupDeletionNotice({ commands }: { commands: ReturnType<typeof useArtboardCommands> }) {
  const [, renew] = useState(0);
  const last = commands.history.peek('undo');
  const deadline = last?.kind === 'delete-group' ? last.noticeUntil : 0;
  useEffect(() => {
    if (deadline <= Date.now()) return;
    const timer = setTimeout(() => renew(value => value + 1), deadline - Date.now());
    return () => clearTimeout(timer);
  }, [deadline]);
  const deletion = last?.kind === 'delete-group' && deadline > Date.now() && commands.group.canDelete ? last : undefined;
  return <Toast elevation="lift" open={Boolean(deletion)} className="global-notice group-deletion-notice">
    {deletion && <span className="toast-message">{localized('Удалено %1', screenCount(deletion.boardIds.length))}</span>}
    <div className="toast-actions">
      <Button variant="ghost" disabled={commands.busy} onClick={() => commands.replay('undo')}>{localized('Отменить')}</Button>
      <Button variant="ghost" icon="close" aria-label={localized('Скрыть сообщение')} onClick={() => {
        commands.history.dismissDeletionNotice();
        renew(value => value + 1);
      }} />
    </div>
  </Toast>;
}
