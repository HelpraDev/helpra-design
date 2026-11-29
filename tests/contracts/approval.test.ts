import { expect, it } from 'vitest';
import { addressedSchema, commentVisualComparisonSchema } from '../../src/contracts/index.js';

const revision = 'sha256:' + 'a'.repeat(64);
const comparison = {
  threadId: 'thread', originalAttachmentId: 'original', originalAvailable: true,
  currentRenderId: 'current', currentAvailable: true, anchorResolved: true, viewModes: ['side_by_side', 'swipe', 'onion_skin'],
};

it('round-trips addressed evidence with or without a before/after comparison', () => {
  const addressed = { threadVersion: 1, contentRevision: revision, validationId: 'validation', captureIds: [], summary: 'Updated spacing', limitations: [] };
  expect(addressedSchema.parse(addressed)).toEqual(addressed);
  expect(addressedSchema.parse({ ...addressed, visualComparison: comparison }).visualComparison).toEqual(comparison);
  for (const patch of [
    { originalAvailable: false, originalAttachmentId: undefined, viewModes: [], warningCode: 'missing_original_snapshot' },
    { currentAvailable: false, currentRenderId: undefined, viewModes: [], warningCode: 'render_unavailable' },
    { anchorResolved: false, warningCode: 'unresolved_anchor' },
  ]) expect(commentVisualComparisonSchema.safeParse({ ...comparison, ...patch }).success).toBe(true);
  for (const patch of [
    { originalAttachmentId: undefined }, { currentRenderId: undefined }, { warningCode: 'missing_original_snapshot' },
    { warningCode: 'unresolved_anchor' }, { warningCode: 'render_unavailable' }, { viewModes: ['swipe'] },
  ]) expect(commentVisualComparisonSchema.safeParse({ ...comparison, ...patch }).success).toBe(false);
});

it('advertises comparison modes only with both images and explains each degraded comparison', () => {
  for (const [originalAvailable, currentAvailable, anchorResolved, warningCode] of [
    [false, true, true, 'missing_original_snapshot'], [true, false, true, 'render_unavailable'],
    [true, true, false, 'unresolved_anchor'], [false, false, false, 'missing_original_snapshot'],
  ] as const) {
    const evidence = { ...comparison, originalAvailable, currentAvailable, anchorResolved };
    const viewModes = originalAvailable && currentAvailable ? comparison.viewModes : [];
    expect(commentVisualComparisonSchema.safeParse({ ...evidence, viewModes, warningCode }).success).toBe(true);
    expect(commentVisualComparisonSchema.safeParse({ ...evidence, viewModes }).success).toBe(false);
    if (!viewModes.length)
      expect(commentVisualComparisonSchema.safeParse({ ...evidence, warningCode }).success).toBe(false);
  }
  expect(commentVisualComparisonSchema.safeParse({ ...comparison, originalAvailable: false, viewModes: [], warningCode: 'unresolved_anchor' }).success).toBe(false);
});
