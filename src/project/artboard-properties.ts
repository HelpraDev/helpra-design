import type { SetArtboardAppearanceInput } from '../contracts/artboard-appearance.js';
import type { Artboard } from '../contracts/project.js';
import { placeArtboard } from './artboard-placement.js';

export function updateArtboardProperties(
  board: Artboard, input: Omit<SetArtboardAppearanceInput, 'workingCopyId' | 'artboardId'>,
  siblings: readonly Artboard[], actor?: 'agent' | 'human', updatedAt?: string,
): Artboard {
  const next = { ...board };
  for (const key of ['name', 'theme', 'background', 'borderRadius'] as const) {
    if (input[key] !== undefined) Object.assign(next, { [key]: input[key] });
  }
  const viewport = input.viewport ?? board.viewport;
  next.viewport = { width: input.width ?? viewport.width, height: input.height ?? viewport.height };
  const position = input.position ?? board.position;
  next.position = input.placement
    ? placeArtboard(siblings.filter(sibling => sibling.id !== board.id), next.viewport, input.placement)
    : { x: input.x ?? position.x, y: input.y ?? position.y };
  const enabled = input.reference?.enabled ?? input.isReference;
  const note = input.reference?.note !== undefined ? input.reference.note : input.referenceNote;
  const nextEnabled = enabled ?? board.reference?.enabled ?? false;
  const nextNote = note === null ? undefined : note ?? board.reference?.note;
  if ((enabled !== undefined || note !== undefined)
    && (nextEnabled !== board.reference?.enabled || nextNote !== board.reference?.note)) {
    next.reference = {
      enabled: nextEnabled, ...(nextNote !== undefined ? { note: nextNote } : {}),
      updatedAt: updatedAt ?? new Date().toISOString(), ...(actor ? { updatedBy: actor } : {}),
    };
  }
  return next;
}
