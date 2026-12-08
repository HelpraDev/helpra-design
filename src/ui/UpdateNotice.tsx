import { FloatingPill, Modal } from "@helpra/ui/primitives";
import { useCallback, useEffect, useRef, useState, type FocusEvent } from 'react';
import { updateSlotConflictDetails, type UpdateStatus } from '../contracts/application-update.js';
import { ApiError } from './ApiError.js';
import type { DesignClient } from './api.js';
import { hasActiveUpdateDraft, installApplicationUpdate, useApplicationUpdateStatus } from './application-update-client.js';
import { Button } from './primitives.js';
import { useStartupOpening } from './StartupSplash.js';
import { Toast, ToastPortal } from './Toaster.js';
import { usePopover } from './usePopover.js';
import { rememberUpdate, updatePresentation } from './update-preferences.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';
import './update-notice.css';

const toastDurationMs = 9000;
const copy = {
  ru: {
    title: 'Доступна новая версия', pill: 'Доступно обновление',
    update: 'Обновить', later: 'Позже', close: 'Свернуть уведомление', dismiss: 'Скрыть обновление до следующей версии',
    installing: 'Обновляем…', current: 'Текущая версия', target: 'Новая версия',
    admin: 'Обратитесь к системному администратору для обновления',
    editing: 'Завершите редактирование, затем повторите обновление.',
    failed: 'Не удалось обновить Helpra Design. Повторите попытку.',
    unverified: (version: string) => `Не удалось подтвердить установку версии ${version}. Перезапустите сервис и повторите попытку. Если ошибка останется, остановите все экземпляры и переместите неактивную папку этой версии из application-updates в каталоге состояния этого запуска.`,
  },
  en: {
    title: 'New version available', pill: 'Update available',
    update: 'Update', later: 'Later', close: 'Collapse update notice', dismiss: 'Dismiss until the next version',
    installing: 'Updating…', current: 'Current version', target: 'New version',
    admin: 'Contact your system administrator to update',
    editing: 'Finish editing, then try the update again.',
    failed: 'Could not update Helpra Design. Try again.',
    unverified: (version: string) => `Could not verify the installation of version ${version}. Restart the service and try again. If the error persists, stop all instances and move the inactive folder for this version out of application-updates in this instance's state directory.`,
  },
} as const;

export function UpdateNotice({ client }: { client: DesignClient }) {
  if (client.host || client.identity?.authMode === 'electron_embed' || window.self !== window.top) return null;
  return <UpdateOffer client={client} />;
}

function UpdateOffer({ client }: { client: DesignClient }) {
  const startup = useStartupOpening();
  const discovered = useApplicationUpdateStatus(client);
  const [installing, setInstalling] = useState<UpdateStatus>();
  const status = installing ?? discovered;
  if (startup || !status?.availableVersion) return null;
  return <VersionNotice key={status.availableVersion} client={client} status={status} version={status.availableVersion} onInstall={setInstalling} />;
}

function VersionNotice({ client, status, version, onInstall }: {
  client: DesignClient; status: UpdateStatus; version: string; onInstall(value: UpdateStatus | undefined): void;
}) {
  const { language } = useWorkbenchLanguage();
  const text = copy[language];
  const [presentation, setPresentation] = useState(() => updatePresentation(version));
  const [hover, setHover] = useState(false);
  const [hasFocus, setHasFocus] = useState(false);
  const [feedback, setFeedback] = useState<'editing' | 'failed' | 'unverified'>();
  const message = feedback === 'unverified' ? text.unverified(version) : feedback && text[feedback];
  const [busy, setBusy] = useState(false);
  const job = useRef<AbortController | undefined>(undefined);
  const capturedDraft = useRef(false);
  const remaining = useRef(toastDurationMs);
  const managed = status.mode === 'kubernetes';
  const popover = usePopover(false);
  const collapse = useCallback(() => setPresentation('pill'), []);

  useEffect(() => {
    if (presentation === 'toast') rememberUpdate(version, 'seen');
  }, [presentation, version]);
  useEffect(() => {
    if (presentation !== 'toast' || hover || hasFocus || busy || feedback) return;
    const started = performance.now();
    const timer = setTimeout(collapse, remaining.current);
    return () => { clearTimeout(timer); remaining.current = Math.max(0, remaining.current - (performance.now() - started)); };
  }, [presentation, hover, hasFocus, busy, feedback, collapse]);
  useEffect(() => () => job.current?.abort(), []);

  function dismiss() {
    rememberUpdate(version, 'dismissed');
    setPresentation('dismissed');
  }
  function update() {
    if (managed || job.current) return;
    if (capturedDraft.current || hasActiveUpdateDraft()) {
      capturedDraft.current = false;
      setFeedback('editing');
      return;
    }
    const controller = new AbortController();
    job.current = controller;
    setFeedback(undefined);
    setBusy(true);
    onInstall(status);
    void installApplicationUpdate(client, version, controller.signal).then(() => location.reload()).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      job.current = undefined;
      setBusy(false);
      setFeedback(error instanceof ApiError && error.status === 409 && error.code === 'update_conflict' &&
        updateSlotConflictDetails.safeParse(error.details).success ? 'unverified' : 'failed');
      onInstall(undefined);
    });
  }
  function blur(event: FocusEvent<HTMLDivElement>) {
    if (!event.currentTarget.contains(event.relatedTarget)) setHasFocus(false);
  }
  const captureDraft = () => { capturedDraft.current = hasActiveUpdateDraft(); };

  return <>
    <Toast open={presentation === 'toast'} layout="column" className="update-toast" data-update-layer="" data-update-mode={status.mode}
      data-testid="update-toast" role="region" aria-label={text.title} onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}
      onFocus={() => setHasFocus(true)} onBlur={blur}>
      <div className="update-toast-heading">
        <span className="update-dot" aria-hidden="true" />
        <strong role="status">{text.title} <span className="update-version">v{version}</span></strong>
        <Button variant="ghost" icon="close" className="update-close" aria-label={text.close} onClick={collapse} />
      </div>
      {managed && <p className="update-message">{text.admin}</p>}
      {message && <p className="update-message" role="status">{message}</p>}
      <div className="update-actions">
        {!managed && <Button variant="primary" onPointerDown={captureDraft} onClick={update} disabled={busy}>{text.update}</Button>}
        <Button variant="ghost" onClick={collapse}>{text.later}</Button>
      </div>
    </Toast>
    {presentation === 'pill' && <ToastPortal>
      <div className="update-layer" data-update-layer="">
        {managed && <div {...popover.panel} className="update-popover" inert={popover.panel.hidden} role="region" aria-label={text.pill} tabIndex={0}>
          <div className="update-versions"><span>{text.current} <b>v{status.currentVersion}</b></span><span>{text.target} <b>v{version}</b></span></div>
          <p className="update-message">{text.admin}</p>
        </div>}
        {message && <p className="update-popover update-feedback" role="status">{message}</p>}
        <FloatingPill surface="float" elevation="fab" className="update-pill" data-testid="update-pill">
          <Button variant="ghost" className="update-pill-action" data-tooltip={`v${version}`} {...(managed ? popover.trigger : {
            onPointerDown: captureDraft, onClick: update, disabled: busy,
          })}>
            <span className="update-dot" aria-hidden="true" />{text.pill}
          </Button>
          <Button variant="ghost" icon="close" className="update-close" aria-label={text.dismiss} onClick={dismiss} />
        </FloatingPill>
      </div>
    </ToastPortal>}
    <Modal open={busy} dismissible={false} className="update-progress" heading={<span role="status">{text.installing}</span>} onClose={collapse}>
      <span className="update-dot" aria-hidden="true" />
    </Modal>
  </>;
}
