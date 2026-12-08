import type { DesignClient } from '../api.js';
import { useAutomaticCommentAttachment } from '../useAutomaticCommentAttachment.js';
import { message } from '../workbenchI18n.js';
import { makeDrawingAttachment, type DrawingCaptureLayer } from './drawingAttachment.js';

export function useDrawingAttachment(client: DesignClient, workingCopyId: string, revision: string, open: boolean, layers: DrawingCaptureLayer[], generation: number) {
  const key = open && layers.length ? JSON.stringify([workingCopyId, revision, generation, layers.map(({ artboard, render, blank, layer }) =>
    [artboard.theme, artboard.scenario.id, artboard.background, render?.renderId, blank, layer])]) : null;
  return useAutomaticCommentAttachment(client, workingCopyId, key,
    signal => makeDrawingAttachment(client, workingCopyId, revision, layers, signal), message('drawingImageFailed'));
}
