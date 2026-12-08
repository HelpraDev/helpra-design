import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { ReviewImage, ReviewImageInput } from '../contracts/review-image.js';
import { errorMessage, type DesignClient } from './api.js';
import { commentAttachmentTimeoutMs, withCommentDeadline } from './commentDeadline.js';
import { encodeReviewImage, uploadReviewFiles } from './reviewAttachmentUpload.js';

type Result<T> = { key: string } & ({ image: ReviewImage; metadata: T; inline?: ReviewImageInput; error?: never } |
  { error: string; image?: never; inline?: never; metadata?: never });

async function inlineImage(file: File) {
  const { input: inline, receipt } = await encodeReviewImage(file, 'image/png');
  const image: ReviewImage = { ...receipt, fileName: inline.fileName, url: `data:image/png;base64,${inline.base64}`, resourceUri: '' };
  return { inline, image };
}

export function useAutomaticCommentAttachment<T>(client: DesignClient, workingCopyId: string, key: string | null,
  makeFile: (signal: AbortSignal) => Promise<{ file: File; metadata: T }>, failureMessage: string) {
  const [result, setResult] = useState<Result<T>>();
  const [attempt, setAttempt] = useState(0);
  const lifecycle = useRef<AbortController>(null);
  const current = result?.key === key ? result : undefined;
  const pending = key !== null && !current;
  const capture = useEffectEvent(async (captureKey: string, lifecycle: AbortSignal) => {
    try {
      const { file, metadata } = await withCommentDeadline(commentAttachmentTimeoutMs, makeFile, lifecycle);
      const attachment = client.can('design_upload_review_attachment')
        ? await uploadReviewFiles(client, workingCopyId, [file], { signal: lifecycle })
          .then(({ uploaded: [image], rejected }): Result<T> => image
            ? { key: captureKey, image, metadata } : { key: captureKey, error: rejected[0]?.message || failureMessage })
        : { key: captureKey, metadata, ...await withCommentDeadline(commentAttachmentTimeoutMs, () => inlineImage(file), lifecycle) };
      if (!lifecycle.aborted) setResult(attachment);
    } catch (reason) {
      if (!lifecycle.aborted) setResult({ key: captureKey, error: errorMessage(reason) || failureMessage });
    }
  });

  useLayoutEffect(() => {
    if (!pending || key === null) return;
    const controller = new AbortController();
    lifecycle.current = controller;
    return () => { controller.abort(); lifecycle.current = null; };
  }, [pending, key, attempt]);

  useEffect(() => {
    if (key !== null && lifecycle.current) void capture(key, lifecycle.current.signal);
  }, [pending, key, attempt]);

  return { image: current?.image, inline: current?.inline, metadata: current?.metadata, error: current?.error, pending, retry: () => {
    setResult(undefined);
    setAttempt(value => value + 1);
  } };
}
