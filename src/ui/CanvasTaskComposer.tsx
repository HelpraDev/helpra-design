import { browserUuid } from '../shared/browser-uuid.js';
import { Button as UiButton } from "@helpra/ui/primitives";
import { useLayoutEffect, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { maxCanvasTaskText, type CanvasTaskRequest } from '../contracts/canvas-task.js';
import { keyOfTarget } from '../shared/agent-dispatch.js';
import { AgentTargetPicker } from './AgentTargetPicker.js';
import { CommentTextarea } from './CommentTextarea.js';
import { AttachmentComposerStrip, useReviewAttachments } from './ReviewAttachments.js';
import { useAgentDelivery } from './agentDelivery.js';
import { errorMessage, type DesignClient } from './api.js';
import { copyArtboardGroupLinks } from './artboardGroupLinks.js';
import { sendCanvasTask } from './canvasTaskDelivery.js';
import { useCanvasSurface } from './external/canvas-surface.js';
import { localized } from './localizedCopy.js';
import type { OpenProject } from './models.js';
import { IconButton, Icon } from './primitives.js';
import type { SceneFrame } from './scene.js';
import { ownsNestedPopover } from './usePopover.js';
import './canvas-task-composer.css';

export interface CanvasTaskDraft {
  frames: readonly SceneFrame[];
  anchor: { x: number; y: number };
  returnFocus?: HTMLElement;
}

export function CanvasTaskComposer({ client, project, draft, onClose, onNotice }: {
  client: DesignClient;
  project: OpenProject;
  draft: CanvasTaskDraft;
  onClose: () => void;
  onNotice: (text: string) => void;
}) {
  const { visible, portal } = useCanvasSurface();
  const { workingCopyId, contentRevision } = project;
  const delivery = useAgentDelivery(client, workingCopyId, visible, { canvasTask: true });
  const attachments = useReviewAttachments(client, workingCopyId);
  const [frames, setFrames] = useState(draft.frames);
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ref = useRef<HTMLFormElement>(null);
  const active = useRef(false);
  const pending = useRef<CanvasTaskRequest | undefined>(undefined);
  const heading = localized('Отправить агенту');
  const placeholder = localized('Что нужно сделать с этими макетами?');
  const target = delivery.target;
  const ready = Boolean(instruction.trim() && frames.length && target?.selectable && delivery.protocol === 2);

  function close() {
    onClose();
    draft.returnFocus?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    const form = ref.current;
    if (!visible || !form) return;
    const place = () => {
      const bounds = form.getBoundingClientRect();
      const { clientWidth, clientHeight } = document.documentElement;
      form.style.left = `${Math.max(12, Math.min(draft.anchor.x, clientWidth - bounds.width - 12))}px`;
      form.style.top = `${Math.max(12, Math.min(draft.anchor.y, clientHeight - bounds.height - 12))}px`;
    };
    place();
    form.querySelector<HTMLButtonElement>('.canvas-task-close')?.focus({ preventScroll: true });
    const observer = new ResizeObserver(place);
    observer.observe(form);
    window.addEventListener('resize', place);
    return () => { observer.disconnect(); window.removeEventListener('resize', place); };
  }, [draft, visible, portal]);

  useLayoutEffect(() => {
    const form = ref.current;
    if (!visible || !form) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || ownsNestedPopover(form)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!active.current) {
        onClose();
        draft.returnFocus?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('keydown', escape, true);
    return () => document.removeEventListener('keydown', escape, true);
  }, [draft, onClose, visible]);

  function dragOver(event: DragEvent) {
    if (!busy && event.dataTransfer.types.includes('Files')) event.preventDefault();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!target || !ready || active.current || attachments.uploading) return;
    active.current = true;
    setBusy(true);
    setError('');
    const input = {
      expectedRevision: contentRevision, artboardIds: frames.map(frame => frame.artboard.id),
      text: instruction.trim(), destination: keyOfTarget(target), attachmentIds: attachments.attachments.map(image => image.attachmentId),
    };
    const existing = pending.current;
    const task = existing && JSON.stringify({ ...input, operationId: existing.operationId }) === JSON.stringify(existing)
      ? existing : { ...input, operationId: browserUuid() };
    pending.current = task;
    try {
      const result = await sendCanvasTask(client, workingCopyId, task, delivery.sessionIde, delivery.followCurrent);
      if (result.phase === 'settled' && result.status === 'failed') {
        pending.current = undefined;
        setError(localized('Не удалось отправить задание агенту.'));
        return;
      }
      onNotice(localized(result.phase !== 'settled' || result.status === 'queued' ? 'Задание передано в очередь доставки.'
        : result.status === 'unknown' ? 'Не удалось подтвердить доставку.' : 'Задание отправлено агенту.'));
      close();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      active.current = false;
      setBusy(false);
    }
  }

  if (!visible) return null;
  return createPortal(
    <form ref={ref} className="canvas-task-composer" data-canvas-overlay="" role="dialog" aria-label={heading}
      onSubmit={submit} onDragOver={dragOver} onDrop={event => { if (!busy) attachments.onDrop(event); }}>
      <header className="canvas-task-header">
        <strong>{heading}</strong>
        <AgentTargetPicker delivery={delivery} compact />
        <IconButton size="sm" type="button" className="canvas-task-close" disabled={busy} aria-label={localized('Закрыть')} onClick={close} icon={<Icon name="close" size={14} />} />
      </header>
      <div className="canvas-task-chips" role="group" aria-label={localized('Макеты для отправки')}>
        {frames.map(frame => (
          <span className="canvas-task-chip" data-tooltip={frame.artboard.name} data-tooltip-passive="" key={frame.artboard.id}>
            <span>{frame.artboard.name}</span>
            <IconButton size="sm" type="button" disabled={busy} aria-label={localized('Убрать «%1»', frame.artboard.name)}
              onClick={() => setFrames(current => current.filter(row => row.artboard.id !== frame.artboard.id))} icon={<Icon name="close" size={11} />} />
          </span>
        ))}
      </div>
      <CommentTextarea aria-label={placeholder} placeholder={placeholder} value={instruction} maxLength={maxCanvasTaskText} disabled={busy}
        onChange={event => setInstruction(event.target.value)} onPaste={attachments.onPaste} />
      <footer className="canvas-task-footer">
        <AttachmentComposerStrip client={client} workingCopyId={workingCopyId} compact disabled={busy}
          attachments={attachments.attachments} onChange={attachments.setAttachments} onAddFiles={attachments.addFiles}
          uploading={attachments.uploading} uploadError={attachments.uploadError} />
        <UiButton variant="ghost" size="sm" type="button" className="canvas-task-links" disabled={!frames.length}
          onClick={() => void copyArtboardGroupLinks(workingCopyId, frames, onNotice)}>{localized('Копировать ссылки')}</UiButton>
        <UiButton variant="ghost" size="sm" type="submit" className="canvas-task-send" disabled={!ready || busy || attachments.uploading}>
          {localized('Отправить (%1)', frames.length)}
        </UiButton>
      </footer>
      {error && <p role="alert" className="canvas-task-error">{error}</p>}
    </form>, portal ?? document.body,
  );
}
