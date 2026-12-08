import { Button as UiButton, useOverlayDismissal } from "@helpra/ui/primitives";
import { useCanvasSurface } from './external/canvas-surface.js';
import { localized } from "./localizedCopy.js";
import { useCallback, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { createPortal } from "react-dom";
import {
  MAX_REVIEW_ATTACHMENTS,
  reviewImageMimeSchema,
  type ReviewImage,
} from "../contracts/review-image.js";
import type { DesignClient } from "./api.js";
import { Button, IconButton, Icon, Notice } from "./primitives.js";
import { mergeRejectedReviewFiles, uploadReviewFiles, type RejectedReviewFile } from "./reviewAttachmentUpload.js";
import "./review-attachments.css";

const allowedMimes = new Set<string>(reviewImageMimeSchema.options);

export function AttachmentUploadProblems({ rejected, disabled, onRetry, onDiscard }: {
  rejected: readonly RejectedReviewFile[]; disabled: boolean; onRetry(): void; onDiscard(): void;
}) {
  if (!rejected.length) return null;
  return <Notice error>
    <ul className="review-attachment-errors">
      {rejected.map(({ file, message }, index) => <li key={`${file.name}-${index}`}>{file.name} — {message}</li>)}
    </ul>
    <Button variant="ghost" disabled={disabled} onClick={onRetry}>{localized("Повторить")}</Button>
    <Button variant="ghost" disabled={disabled} onClick={onDiscard}>{localized("Продолжить без этих фото")}</Button>
  </Notice>;
}

function extractClipboardFiles(event: ClipboardEvent): File[] {
  const { clipboardData } = event;
  const fromItems = Array.from(clipboardData?.items ?? []).flatMap(item => {
    if (item.kind !== "file") return [];
    const file = item.getAsFile();
    return file ? [file] : [];
  });
  const unmatchedItems = [...fromItems];
  const extraFiles = Array.from(clipboardData?.files ?? []).filter(file => {
    const index = unmatchedItems.findIndex(item =>
      item === file || (item.name === file.name && item.size === file.size && item.type === file.type));
    if (index === -1) return true;
    unmatchedItems.splice(index, 1);
    return false;
  });
  return [...fromItems, ...extraFiles];
}

export function useReviewAttachments(client?: DesignClient, workingCopyId?: string, {
  initialAttachments = [], reservedSlots = 0, automaticImage, retainRejected = false,
}: { initialAttachments?: ReviewImage[]; reservedSlots?: number; automaticImage?: ReviewImage; retainRejected?: boolean } = {}) {
  const [attachments, updateAttachments] = useState(initialAttachments);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [uploadError, setUploadError] = useState("");
  const [rejected, setRejected] = useState<RejectedReviewFile[]>([]);
  const attachmentsRef = useRef(attachments);
  const automatic = useRef({ reservedSlots, image: automaticImage });
  automatic.current = { reservedSlots, image: automaticImage };
  const uploadCount = useRef(0);
  const uploadQueue = useRef(Promise.resolve());
  const lifecycle = useRef<AbortController>(undefined);

  useLayoutEffect(() => () => lifecycle.current?.abort(), []);

  const setAttachments = useCallback((next: ReviewImage[]) => {
    attachmentsRef.current = next;
    updateAttachments(next);
  }, []);

  const addFiles = useCallback(
    async (files: readonly File[]) => {
      if (!files.length || !client || !workingCopyId || !client.can("design_upload_review_attachment")) return;
      const { signal } = lifecycle.current ??= new AbortController();
      setUploadingCount(++uploadCount.current);
      setUploadError("");
      const upload = uploadQueue.current.then(async () => {
        try {
          if (signal.aborted) return;
          const { image, reservedSlots } = automatic.current;
          const existing = image ? [...attachmentsRef.current, image] : attachmentsRef.current;
          const result = await uploadReviewFiles(client, workingCopyId, files, { existing, reservedSlots: image ? 0 : reservedSlots, signal,
            keepDraftPreview: client.identity?.mode === "external" });
          if (signal.aborted) return;
          const images = [...attachmentsRef.current, ...result.uploaded];
          setAttachments([...new Map(images.map(entry => [entry.attachmentId, entry])).values()]);
          setUploadError(result.rejected.at(-1)?.message ?? "");
          if (retainRejected) setRejected(previous => mergeRejectedReviewFiles(previous, result.rejected,
            image ? [...images, image] : images, files));
        } catch (reason) {
          if (!signal.aborted) throw reason;
        } finally {
          if (!signal.aborted) setUploadingCount(--uploadCount.current);
        }
      });
      uploadQueue.current = upload;
      await upload;
    },
    [client, workingCopyId, setAttachments, retainRejected],
  );
  const { onPaste, onDrop, resetPasteCounter } = useReviewAttachmentInput(client, addFiles);
  const discardFailed = useCallback(() => {
    setRejected([]);
    setUploadError("");
  }, []);
  const cancelUploads = useCallback(() => {
    lifecycle.current?.abort();
    lifecycle.current = undefined;
    uploadQueue.current = Promise.resolve();
    uploadCount.current = 0;
    setUploadingCount(0);
  }, []);
  const reset = useCallback(() => {
    cancelUploads();
    resetPasteCounter();
    setAttachments([]);
    discardFailed();
  }, [cancelUploads, discardFailed, resetPasteCounter, setAttachments]);

  return {
    attachments,
    setAttachments,
    uploadingCount,
    uploading: uploadingCount > 0,
    hasPendingUploads: () => uploadCount.current > 0,
    uploadError: rejected.at(-1)?.message || uploadError,
    setUploadError,
    rejected,
    discardFailed,
    retryFailed: () => { void addFiles(rejected.map(item => item.file)); },
    addFiles,
    onPaste,
    onDrop,
    reset,
    cancelUploads,
  };
}

export function useReviewAttachmentInput(client: DesignClient | undefined, addFiles: (files: readonly File[]) => Promise<void>) {
  const pastedImages = useRef(0);
  const resetPasteCounter = useCallback(() => { pastedImages.current = 0; }, []);
  const onPaste = useCallback(
    (event: ClipboardEvent) => {
      const files = extractClipboardFiles(event);
      if (!files.length || !client?.can("design_upload_review_attachment")) return;
      event.preventDefault();
      void addFiles(files.map(file => {
        if (file.name.trim() || !allowedMimes.has(file.type)) return file;
        const extension = file.type === "image/jpeg" ? "jpg" : file.type.slice("image/".length);
        return new File([file], `pasted-image-${++pastedImages.current}.${extension}`, { type: file.type });
      }));
    },
    [addFiles, client],
  );

  const onDrop = useCallback(
    (event: DragEvent) => {
      const files = Array.from(event.dataTransfer.files);
      if (!files.length) return;
      event.preventDefault();
      void addFiles(files);
    },
    [addFiles],
  );

  return { onPaste, onDrop, resetPasteCounter };
}

export function AttachmentComposerStrip({
  client,
  workingCopyId,
  attachments,
  onChange,
  onAddFiles,
  uploading: externalUploading,
  uploadError: externalError,
  disabled = false,
  compact = false,
  showPreviews = true,
  showFeedback = true,
  reservedSlots = 0,
}: {
  client: DesignClient;
  workingCopyId: string;
  attachments: ReviewImage[];
  onChange: (next: ReviewImage[]) => void;
  onAddFiles?: (files: readonly File[]) => Promise<void> | void;
  uploading?: boolean;
  uploadError?: string;
  disabled?: boolean;
  compact?: boolean;
  showPreviews?: boolean;
  showFeedback?: boolean;
  reservedSlots?: number;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [localUploadingCount, setLocalUploadingCount] = useState(0);
  const [localError, setLocalError] = useState("");
  const canUpload = client.can("design_upload_review_attachment");
  const uploading = externalUploading ?? localUploadingCount > 0;
  const error = externalError || localError;

  async function handleFiles(files: readonly File[]) {
    if (!files.length || disabled || !canUpload) return;
    if (onAddFiles) {
      await onAddFiles(files);
      return;
    }
    setLocalUploadingCount((count) => count + 1);
    setLocalError("");
    try {
      const result = await uploadReviewFiles(client, workingCopyId, files, { existing: attachments });
      if (result.uploaded.length) {
        const deduped = new Map(attachments.map((item) => [item.attachmentId, item]));
        for (const item of result.uploaded) deduped.set(item.attachmentId, item);
        onChange([...deduped.values()].slice(0, MAX_REVIEW_ATTACHMENTS));
      }
      if (result.rejected.length) setLocalError(result.rejected.at(-1)?.message ?? "");
    } finally {
      setLocalUploadingCount((count) => Math.max(0, count - 1));
    }
  }

  if (!canUpload) return null;

  return (
    <div className={`review-attachment-strip ${compact ? "compact" : ""}`}>
      <input
        ref={inputRef}
        type="file"
        accept={reviewImageMimeSchema.options.join(",")}
        multiple
        hidden
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          void handleFiles(files);
        }}
      />
      {showPreviews && <AttachmentDraftPreviews attachments={attachments} onChange={onChange} />}
      <div className="review-attachment-controls">
        <UiButton variant="ghost" size="sm"
          type="button"
          className="review-attach-btn"
          data-testid="review-attach-button"
          aria-label={localized("Прикрепить изображение")}
          data-tooltip={localized("Прикрепить PNG/JPG/WebP (или Ctrl+V)")}
          disabled={disabled || uploading || attachments.length + reservedSlots >= MAX_REVIEW_ATTACHMENTS}
          onClick={() => inputRef.current?.click()}
        >
          <Icon name="paperclip" size={14} />
          {!compact && <span>{uploading ? localized("Загрузка…") : localized("Фото")}</span>}
        </UiButton>
        {showFeedback && <ReviewAttachmentFeedback uploading={uploading} error={error} />}
      </div>
    </div>
  );
}

export function ReviewAttachmentFeedback({ uploading, error }: { uploading: boolean; error?: string }) {
  return <>
    {uploading && <span className="review-attachment-status" role="status" data-testid="review-attachment-uploading">
      {localized("Загрузка изображения…")}</span>}
    {error && <span className="review-attachment-error" role="alert">{error}</span>}
  </>;
}

export function AttachmentDraftPreviews({ attachments, onChange, lockedId, pending, disabled, lightboxPortal }: {
  attachments: ReviewImage[];
  onChange(next: ReviewImage[]): void;
  lockedId?: string;
  pending?: string;
  disabled?: boolean;
  lightboxPortal?: HTMLElement;
}) {
  const [lightbox, setLightbox] = useState<ReviewImage | null>(null);
  if (!attachments.length && !pending) return null;
  return (
    <div className="review-attachment-thumbs" data-testid="review-attachment-drafts">
      {pending && <span className="review-attachment-thumb review-attachment-pending" role="status" aria-label={pending}>…</span>}
      {attachments.map((item) => (
        <div key={item.attachmentId} className="review-attachment-thumb">
          <UiButton variant="ghost" size="sm" type="button" className="review-attachment-preview-btn"
            aria-label={localized("Открыть вложение %1", item.fileName)} onClick={() => setLightbox(item)}>
            <img src={item.url} alt={item.fileName} />
          </UiButton>
          {item.attachmentId !== lockedId && <IconButton size="sm"
            type="button"
            className="review-attachment-remove"
            aria-label={localized("Удалить вложение %1", item.fileName)}
            disabled={disabled}
            onClick={() => onChange(attachments.filter((entry) => entry.attachmentId !== item.attachmentId))} icon={<Icon name="close" size={11} />} />}
        </div>
      ))}
      {lightbox && <AttachmentLightbox image={lightbox} owner={lightboxPortal} onClose={() => setLightbox(null)} />}
    </div>
  );
}

export function ReviewAttachmentGallery({ attachments }: { attachments?: readonly ReviewImage[] }) {
  const [lightbox, setLightbox] = useState<ReviewImage | null>(null);
  if (!attachments?.length) return null;

  return (
    <>
      <div className="review-attachment-gallery" data-testid="review-attachment-gallery">
        {attachments.map((item) => (
          <UiButton variant="ghost" size="sm"
            key={item.attachmentId}
            type="button"
            className="review-attachment-preview-btn"
            aria-label={localized("Открыть вложение %1", item.fileName)}
            onClick={() => setLightbox(item)}
          >
            <img src={item.url} alt={item.fileName} />
          </UiButton>
        ))}
      </div>
      {lightbox && <AttachmentLightbox image={lightbox} onClose={() => setLightbox(null)} />}
    </>
  );
}

function AttachmentLightbox({ image, onClose, owner }: { image: ReviewImage; onClose: () => void; owner?: HTMLElement }) {
  const { portal } = useCanvasSurface();
  const previewButton = useRef(document.activeElement);
  const panel = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  function close() {
    onClose();
    if (previewButton.current instanceof HTMLElement) previewButton.current.focus();
  }
  useLayoutEffect(() => {
    const element = panel.current;
    if (!element || !owner) return;
    element.showPopover?.();
    closeButton.current?.focus({ preventScroll: true });
    return () => { if (element.matches(":popover-open")) element.hidePopover(); };
  }, [owner]);
  useOverlayDismissal({
    document: owner?.ownerDocument ?? null,
    contains: target => panel.current?.contains(target) === true,
    onDismiss: close,
  });
  return createPortal(
    <div ref={panel} popover={owner ? "manual" : undefined} className="review-lightbox" role="dialog" aria-label={image.fileName} data-canvas-overlay=""
      onClick={close} onKeyDown={event => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        close();
      }}>
      <div className="review-lightbox-inner" onClick={event => event.stopPropagation()}>
        <header className="review-lightbox-head">
          <span className="truncate">{image.fileName}</span>
          <IconButton ref={closeButton} size="sm" autoFocus={!owner} type="button" className="review-lightbox-close"
            aria-label={localized("Закрыть просмотр")} onClick={close} icon={<Icon name="close" size={16} />} />
        </header>
        <img src={image.url} alt={image.fileName} />
      </div>
    </div>,
    owner ?? portal ?? document.body,
  );
}
