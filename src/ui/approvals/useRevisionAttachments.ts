import { useEffect, useEffectEvent, useState } from 'react';
import { listArtboardApprovalsOutputSchema, type ArtboardApprovalItem } from '../../contracts/artboard-approval.js';
import type { ReviewImage } from '../../contracts/review-image.js';
import type { DesignClient } from '../api.js';
import { useReviewAttachments } from '../ReviewAttachments.js';

export type RevisionApproval = Pick<ArtboardApprovalItem, 'artboardId' | 'pageId' | 'approval' | 'attachments' | 'approvalVersion'>;
type LoadMode = 'open' | 'rebase' | 'replace';
type Load = { mode: LoadMode; draft?: { baseline: readonly string[]; images: readonly ReviewImage[] } };

export function savedRevisionImages(ids: readonly string[], images: readonly ReviewImage[]): ReviewImage[] | undefined {
  const byId = new Map(images.map(image => [image.attachmentId, image]));
  const ordered = ids.flatMap(id => byId.get(id) ?? []);
  return ordered.length === ids.length ? ordered : undefined;
}

export function rebaseRevisionImages(latest: readonly ReviewImage[], baseline: readonly string[], edited: readonly ReviewImage[]) {
  const kept = new Set(edited.map(image => image.attachmentId));
  const removed = new Set(baseline.filter(id => !kept.has(id)));
  const original = new Set(baseline);
  const images = new Map(latest.filter(image => !removed.has(image.attachmentId)).map(image => [image.attachmentId, image]));
  for (const image of edited) {
    if (!original.has(image.attachmentId)) images.set(image.attachmentId, image);
  }
  return [...images.values()];
}

export function useRevisionAttachments({
  client, workingCopyId, approval, recovering, recoveryImages, onLoaded,
}: {
  client?: DesignClient; workingCopyId?: string; approval: RevisionApproval; recovering: boolean;
  recoveryImages?: ReviewImage[]; onLoaded: (item: ArtboardApprovalItem, mode: LoadMode) => void;
}) {
  const [source] = useState(approval);
  const [version, setVersion] = useState(source.approvalVersion);
  const [reviewSequence, setReviewSequence] = useState<number>();
  const [baseline, setBaseline] = useState(source.approval?.attachmentIds ?? []);
  const [load, setLoad] = useState<Load | undefined>(() => recovering ? undefined : { mode: 'open' });
  const canLoad = Boolean(client?.can('design_list_artboard_approvals') && workingCopyId);
  const [loading, setLoading] = useState(canLoad && !recovering);
  const [loadError, setError] = useState(false);
  const media = useReviewAttachments(client, workingCopyId, { retainRejected: true,
    initialAttachments: recoveryImages ?? source.attachments ?? source.approval?.attachments });
  const { setAttachments } = media;
  const loaded = useEffectEvent(onLoaded);

  useEffect(() => {
    if (!load || !canLoad || !client || !workingCopyId) return;
    const controller = new AbortController();
    void client.operation('design_list_artboard_approvals', { workingCopyId, pageId: source.pageId },
      listArtboardApprovalsOutputSchema, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      const item = result.artboards.find(item => item.artboardId === source.artboardId);
      const ids = item?.approval?.attachmentIds ?? [];
      const images = savedRevisionImages(ids, item?.attachments ?? item?.approval?.attachments ?? []);
      if (item && images) {
        setAttachments(load.draft ? rebaseRevisionImages(images, load.draft.baseline, load.draft.images) : images);
        setVersion(item.approvalVersion);
        setReviewSequence(result.reviewSequence);
        setBaseline(ids);
        loaded(item, load.mode);
      } else setError(true);
      setLoading(false);
    }, () => {
      if (controller.signal.aborted) return;
      setError(true);
      setLoading(false);
    });
    return () => controller.abort();
  }, [canLoad, client, load, setAttachments, source, workingCopyId]);

  function read(next: Load) {
    if (!canLoad) return;
    setError(false);
    setLoading(true);
    setLoad(next);
  }

  return { ...media, loading, loadError, approvalVersion: version, reviewSequence,
    retryLoad: () => read({ mode: 'open', ...load }),
    rebase: () => read({ mode: 'rebase', draft: { baseline, images: media.attachments } }),
    replace: () => read({ mode: 'replace' }) };
}
