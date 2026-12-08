import { describe, expect, it } from 'vitest';
import { isPreviewNoticeDiagnostic } from '../../src/ui/previewRecord.js';

describe('live preview notices', () => {
 it('keeps incomplete scenario readiness out of canvas notices', () => {
  expect(isPreviewNoticeDiagnostic('preview_readiness_incomplete')).toBe(false);
 });

 it.each(['preview_script_error', 'scenario_requires_render'])('still reports %s', code => {
  expect(isPreviewNoticeDiagnostic(code)).toBe(true);
 });
});
