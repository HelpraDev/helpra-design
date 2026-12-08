import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { artboardSchema } from '../../src/contracts/project.js';
import { DesignClient } from '../../src/ui/api.js';
import { ArtboardApprovalChip } from '../../src/ui/approvals/ArtboardApprovalChip.js';
import type { InlineApproval } from '../../src/ui/approvals/useInlineApproval.js';

it('uses the same size hooks for the accessible static status and the editable approval control', async () => {
  const artboard = artboardSchema.parse(JSON.parse(await readFile(new URL(
    '../../examples/demo-project/canvases/landing/pages/main/artboards/desktop/artboard.json', import.meta.url,
  ), 'utf8')));
  artboard.approval = { status: 'approved', updatedAt: '2026-01-01T00:00:00.000Z' };
  const menu: InlineApproval = {
    id: 'approval', anchor: null, dismiss: vi.fn(), toggle: vi.fn(),
    controls: {
      canEdit: true, canManageQueue: true, busy: false, error: '', workingCopyId: 'demo',
      client: new DesignClient('synthetic', 'http://127.0.0.1:4444'), clearError: vi.fn(), setStatus: vi.fn(), saveNoteWithDelivery: vi.fn(),
      displayItems: new Map(), statuses: undefined,
      cancelAdvanceForInlineDraft: vi.fn(), trackInlineDraft: vi.fn(), approvalWriteFor: vi.fn(),
    },
  };
  const chip = (disabled: boolean) => renderToStaticMarkup(createElement(ArtboardApprovalChip, { artboard, menu, disabled }));
  expect(chip(false)).toMatch(/<button (?=[^>]*artboard-approval-chip)[^>]*aria-label="Одобрено"/);
  const playChip = chip(true);
  expect(playChip).toMatch(/<span (?=[^>]*artboard-approval-chip)(?=[^>]*role="status")[^>]*aria-label="Одобрено"/);
  expect(playChip).not.toMatch(/<button|inert/);
});
