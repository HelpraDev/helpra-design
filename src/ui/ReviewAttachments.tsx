import { localized } from "./localizedCopy.js";
import { useCallback, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { createPortal } from "react-dom";
import {
  MAX_REVIEW_ATTACHMENTS,
  MAX_REVIEW_IMAGE_BYTES,
  reviewImageMimeSchema,
  reviewImageSchema,
  type ReviewImage,
} from "../contracts/review-image.js";
import { DesignClient, errorMessage } from "./api.js";
import { Icon } from "./primitives.js";
import "./review-attachments.css";

const allowedMimes = new Set<string>(reviewImageMimeSchema.options);

async function fileToBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function uploadReviewFiles(
  client: DesignClient,
  workingCopyId: string,
  files: readonly File[],
  existingCount: number,
): Promise<{ uploaded: ReviewImage[]; error: string }> {
  const uploaded: ReviewImage[] = [];
  let error = "";
  const slots = Math.max(0, MAX_REVIEW_ATTACHMENTS - existingCount);
  const candidates = files.slice(0, slots);
  if (files.length > slots) {
    error = localized("Можно прикрепить не более %1 изображений.", MAX_REVIEW_ATTACHMENTS);
  }
  for (const file of candidates) {
    if (!allowedMimes.has(file.type)) {
      error = localized("Поддерживаются только изображения PNG, JPG и WebP.");
      continue;
    }
    if (file.size <= 0 || file.size > MAX_REVIEW_IMAGE_BYTES) {
      error = localized("Размер изображения не должен превышать 10 МБ.");
      continue;
    }
    try {
      const base64 = await fileToBase64(file);
      const safeName = (file.name || `screenshot.${file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg"}`)
        .replace(/[\\/]/g, "_")
        .slice(0, 160);
      const result = await client.operation(
        "design_upload_review_attachment",
        {
          workingCopyId,
          fileName: safeName,
          mimeType: file.type,
          base64,
        },
        reviewImageSchema,
      );
      uploaded.push(result);
    } catch (reason) {
      error = errorMessage(reason);
    }
  }
  return { uploaded, error };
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

export function useReviewAttachments(client?: DesignClient, workingCopyId?: string) {
  const [attachments, updateAttachments] = useState<ReviewImage[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [uploadError, setUploadError] = useState("");
  const attachmentsRef = useRef<ReviewImage[]>([]);
  const uploadQueue = useRef(Promise.resolve());
  const pastedImages = useRef(0);
  const generationRef = useRef(0);

  const setAttachments = useCallback((next: ReviewImage[]) => {
    attachmentsRef.current = next;
    updateAttachments(next);
  }, []);

  const reset = useCallback(() => {
    generationRef.current += 1;
    uploadQueue.current = Promise.resolve();
    pastedImages.current = 0;
    setAttachments([]);
    setUploadingCount(0);
    setUploadError("");
  }, [setAttachments]);

  const addFiles = useCallback(
    async (files: readonly File[]) => {
      if (!files.length || !client || !workingCopyId || !client.can("design_upload_review_attachment")) return;
      const gen = generationRef.current;
      setUploadingCount((count) => count + 1);
      setUploadError("");
      const upload = uploadQueue.current.then(async () => {
        try {
          if (generationRef.current !== gen) return;
          const result = await uploadReviewFiles(client, workingCopyId, files, attachmentsRef.current.length);
          if (generationRef.current !== gen) return;
          const images = [...attachmentsRef.current, ...result.uploaded];
          setAttachments([...new Map(images.map(entry => [entry.attachmentId, entry])).values()]);
          if (result.error) setUploadError(result.error);
        } finally {
          if (generationRef.current === gen) setUploadingCount(count => count - 1);
        }
      });
      uploadQueue.current = upload;
      await upload;
    },
    [client, workingCopyId, setAttachments],
  );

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

  return {
    attachments,
    setAttachments,
    uploadingCount,
    uploading: uploadingCount > 0,
    uploadError,
    setUploadError,
    addFiles,
    onPaste,
    onDrop,
    reset,
  };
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
      const result = await uploadReviewFiles(client, workingCopyId, files, attachments.length);
      if (result.uploaded.length) {
        const deduped = new Map(attachments.map((item) => [item.attachmentId, item]));
        for (const item of result.uploaded) deduped.set(item.attachmentId, item);
        onChange([...deduped.values()].slice(0, MAX_REVIEW_ATTACHMENTS));
      }
      if (result.error) setLocalError(result.error);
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
      {attachments.length > 0 && (
        <div className="review-attachment-thumbs" data-testid="review-attachment-drafts">
          {attachments.map((item) => (
            <div key={item.attachmentId} className="review-attachment-thumb">
              <img src={item.url} alt={item.fileName} />
              <button
                type="button"
                className="review-attachment-remove"
                aria-label={localized("Удалить вложение %1", item.fileName)}
                onClick={() => onChange(attachments.filter((entry) => entry.attachmentId !== item.attachmentId))}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="review-attachment-controls">
        <button
          type="button"
          className="review-attach-btn"
          data-testid="review-attach-button"
          aria-label={localized("Прикрепить изображение")}
          data-tooltip={localized("Прикрепить PNG/JPG/WebP (или Ctrl+V)")}
          disabled={disabled || uploading || attachments.length >= MAX_REVIEW_ATTACHMENTS}
          onClick={() => inputRef.current?.click()}
        >
          <Icon name="paperclip" size={14} />
          {!compact && <span>{uploading ? localized("Загрузка…") : localized("Фото")}</span>}
        </button>
        {uploading && (
          <span className="review-attachment-status" role="status" data-testid="review-attachment-uploading">
            {localized("Загрузка изображения…")}</span>
        )}
        {error && <span className="review-attachment-error" role="alert">{error}</span>}
      </div>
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
          <button
            key={item.attachmentId}
            type="button"
            className="review-attachment-preview-btn"
            aria-label={localized("Открыть вложение %1", item.fileName)}
            onClick={() => setLightbox(item)}
          >
            <img src={item.url} alt={item.fileName} />
          </button>
        ))}
      </div>
      {lightbox &&
        createPortal(
          <div
            className="review-lightbox"
            role="dialog"
            aria-label={lightbox.fileName}
            data-canvas-overlay=""
            onClick={() => setLightbox(null)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setLightbox(null);
            }}
          >
            <div className="review-lightbox-inner" onClick={(event) => event.stopPropagation()}>
              <header className="review-lightbox-head">
                <span className="truncate">{lightbox.fileName}</span>
                <button
                  type="button"
                  className="review-lightbox-close"
                  aria-label={localized("Закрыть просмотр")}
                  onClick={() => setLightbox(null)}
                >
                  <Icon name="close" size={16} />
                </button>
              </header>
              <img src={lightbox.url} alt={lightbox.fileName} />
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
