import { describe, expect, it } from 'vitest';
import { createApprovalOrder } from '../../src/ui/approvals/approvalOrder.js';
import {
  approvalSubtitle,
  buildOptimisticApprovalItem,
  deriveApprovalSections,
  formatRelativeTime,
  frameApproval,
  nextPendingArtboardId,
  patchTopologyApprovals,
} from '../../src/ui/approvals/approvalUtils.js';
import { artboardDescriptor } from '../../src/ui/canvas-render-state.js';
import { easeOutCubic, interpolateCamera } from '../../src/ui/cameraAnimation.js';
import { cameraForArtboardCenter } from '../../src/ui/canvasFit.js';
import type { Topology } from '../../src/ui/models.js';

function makeTopology(): Topology {
  return {
    canvases: [
      { path: 'c1', value: { schemaVersion: 1, id: 'canvas-1', name: 'Landing', pagePaths: ['p1'], order: 0 } },
      { path: 'c2', value: { schemaVersion: 1, id: 'canvas-2', name: 'App', pagePaths: ['p2'], order: 1 } },
    ],
    pages: [
      { path: 'p1', value: { schemaVersion: 1, id: 'page-1', canvasId: 'canvas-1', name: 'Hero', artboardPaths: ['a1', 'a2'], order: 0 } },
      { path: 'p2', value: { schemaVersion: 1, id: 'page-2', canvasId: 'canvas-2', name: 'Inbox', artboardPaths: ['a3', 'a4', 'a5'], order: 0 } },
    ],
    artboards: [
      {
        path: 'a1',
        value: {
          schemaVersion: 1, id: 'board-1', pageId: 'page-1', name: 'Landing Desktop', order: 0,
          position: { x: 0, y: 0 }, viewport: { width: 1120, height: 800 }, theme: 'light',
          entrypoint: { kind: 'html', path: 'src/a.html' }, scenario: { id: 'default' },
          approval: { status: 'pending_approval', updatedAt: '2026-11-25T23:00:00.000Z', note: 'Older pending' },
        },
      },
      {
        path: 'a2',
        value: {
          schemaVersion: 1, id: 'board-2', pageId: 'page-1', name: 'Landing Mobile', order: 1,
          position: { x: 1200, y: 0 }, viewport: { width: 390, height: 844 }, theme: 'light',
          entrypoint: { kind: 'html', path: 'src/b.html' }, scenario: { id: 'default' },
          approval: { status: 'approved', updatedAt: '2026-11-25T23:20:00.000Z' },
        },
      },
      {
        path: 'a3',
        value: {
          schemaVersion: 1, id: 'board-3', pageId: 'page-2', name: 'App Inbox', order: 0,
          position: { x: 0, y: 0 }, viewport: { width: 1120, height: 800 }, theme: 'dark',
          entrypoint: { kind: 'html', path: 'src/c.html' }, scenario: { id: 'default' },
          approval: { status: 'pending_approval', updatedAt: '2026-11-25T23:30:00.000Z', note: 'Newer pending' },
        },
      },
      {
        path: 'a4',
        value: {
          schemaVersion: 1, id: 'board-4', pageId: 'page-2', name: 'App Empty', order: 1,
          position: { x: 1200, y: 0 }, viewport: { width: 1120, height: 800 }, theme: 'dark',
          entrypoint: { kind: 'html', path: 'src/d.html' }, scenario: { id: 'default' },
        },
      },
      {
        path: 'a5',
        value: {
          schemaVersion: 1, id: 'board-5', pageId: 'page-2', name: 'App Settings', order: 2,
          position: { x: 2400, y: 0 }, viewport: { width: 1120, height: 800 }, theme: 'dark',
          entrypoint: { kind: 'html', path: 'src/e.html' }, scenario: { id: 'default' },
          approval: { status: 'in_progress', updatedAt: '2026-11-25T23:25:00.000Z', note: 'Explicit in progress' },
        },
      },
    ],
  };
}

describe('artboard approvals panel utilities and camera flight', () => {
  it('keeps a newer event over delayed HTTP and topology responses for the same board', () => {
    const topology = makeTopology();
    const order = createApprovalOrder();
    const workingCopyId = 'copy';
    const recent = buildOptimisticApprovalItem(topology, 'board-1', 'needs_rework', 'Latest note');
    const stale = buildOptimisticApprovalItem(topology, 'board-1', 'approved');
    const independent = buildOptimisticApprovalItem(topology, 'board-3', 'approved');
    if (!recent || !stale || !independent) throw new Error('Missing approval fixtures');

    expect(order.accept({ workingCopyId, reviewSequence: 2, updated: [recent] })).toEqual([recent]);
    const late = order.accept({ workingCopyId, reviewSequence: 1, updated: [stale, independent] });
    expect(late).toEqual([independent]);
    const snapshot = order.merge(topology, new Map([['board-1', 1], ['board-3', 1]]));
    expect(snapshot.artboards[0]?.value.approval).toMatchObject({ status: 'needs_rework', note: 'Latest note' });
    const fresh = patchTopologyApprovals(topology, [recent, independent]);
    expect(order.merge(fresh, new Map([['board-1', 2], ['board-3', 2]]))).toEqual(fresh);
  });

  it('groups all 4 statuses with explicit in_progress ordered before implicit defaults and accurate counts', () => {
    const sections = deriveApprovalSections(makeTopology());
    expect(sections.counts).toEqual({
      pending_approval: 2,
      in_progress: 2,
      needs_rework: 0,
      approved: 1,
      total: 5,
    });
    expect(sections.pending.map((item) => item.artboardId)).toEqual(['board-3', 'board-1']);
    expect(sections.inProgress.map((item) => item.artboardId)).toEqual(['board-5', 'board-4']);
    expect(sections.inProgress[0]).toMatchObject({ status: 'in_progress', explicitStatus: 'in_progress' });
    expect(sections.inProgress[1]).toMatchObject({ status: 'in_progress', explicitStatus: null });
    expect(sections.approved.map((item) => item.artboardId)).toEqual(['board-2']);
    expect(sections.rework).toEqual([]);
  });

  it('formats relative Russian timestamps cleanly', () => {
    const now = Date.parse('2026-11-25T23:35:00.000Z');
    expect(formatRelativeTime('2026-11-25T23:34:35.000Z', now)).toBe('сейчас');
    expect(formatRelativeTime('2026-11-25T23:31:00.000Z', now)).toBe('4 мин');
    expect(formatRelativeTime('2026-11-25T21:35:00.000Z', now)).toBe('2 ч');
    expect(formatRelativeTime('2026-11-22T23:35:00.000Z', now)).toBe('3 дн');
  });

  it('keeps the full note and page context for the clipped review subtitle', () => {
    const sections = deriveApprovalSections(makeTopology());
    expect(sections.pending.map(approvalSubtitle)).toEqual(['Inbox · Newer pending', 'Hero · Older pending']);
    expect(sections.inProgress.map(approvalSubtitle)).toEqual(['Inbox · Explicit in progress', 'App · Inbox']);
  });

  it('interpolates camera smoothly with easeOutCubic and exact endpoints', () => {
    const from = { x: 0, y: 0, zoom: 0.5 };
    const to = { x: 200, y: -100, zoom: 0.85 };
    const center = { x: 520, y: 460 };
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(1)).toBe(1);
    expect(easeOutCubic(0.5)).toBeGreaterThan(0.5);
    expect(interpolateCamera(from, to, 0, center)).toEqual(from);
    expect(interpolateCamera(from, to, 1, center)).toEqual(to);
    const mid = interpolateCamera(from, to, 0.5, center);
    expect(mid.zoom).toBeCloseTo(0.675, 5);
  });

  it('centers target artboard inside visible canvas area clear of the open right approvals panel', () => {
    const approvalsDrawer = {
      closest: () => null,
      matches: () => false,
      getBoundingClientRect: () => ({ left: 1116, top: 60, width: 312, height: 462, right: 1428, bottom: 522 }),
    };
    const shell = {
      querySelectorAll: () => [approvalsDrawer],
    };
    const surface = {
      closest: () => shell,
      getBoundingClientRect: () => ({ left: 0, top: 48, width: 1440, height: 952, right: 1440, bottom: 1000 }),
    } as unknown as HTMLElement;
    const frame = { x: 1220, y: 0, width: 1120, height: 800 };
    const goal = cameraForArtboardCenter(surface, frame);
    expect(goal).not.toBeNull();
    const { camera, viewportCenter } = goal!;
    const frameLeft = camera.x + frame.x * camera.zoom;
    const frameRight = camera.x + (frame.x + frame.width) * camera.zoom;
    const frameCenterX = (frameLeft + frameRight) / 2;
    expect(frameCenterX).toBeCloseTo(viewportCenter.x, 1);
    expect(frameRight).toBeLessThanOrEqual(1116 - 12 + 0.5);
  });

  it('applies multi-artboard optimistic approval overrides and patches topology without changing render descriptors', () => {
    const topology = makeTopology();
    const first = buildOptimisticApprovalItem(topology, 'board-1', 'approved');
    const second = buildOptimisticApprovalItem(topology, 'board-3', 'needs_rework', 'Поправить сетку');
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    if (!first || !second) return;

    const overrides = new Map([
      [first.artboardId, first],
      [second.artboardId, second],
    ]);
    const sections = deriveApprovalSections(topology, overrides);
    expect(sections.counts).toEqual({
      pending_approval: 0,
      in_progress: 2,
      needs_rework: 1,
      approved: 2,
      total: 5,
    });
    const firstBoard = topology.artboards[0];
    const thirdBoard = topology.artboards[2];
    expect(firstBoard && thirdBoard).toBeTruthy();
    if (!firstBoard || !thirdBoard) return;

    expect(frameApproval(firstBoard.value, overrides)?.status).toBe('approved');
    expect(frameApproval(thirdBoard.value, overrides)).toMatchObject({
      status: 'needs_rework',
      note: 'Поправить сетку',
    });

    const patched = patchTopologyApprovals(topology, [first, second]);
    const patchedFirst = patched.artboards[0];
    const patchedThird = patched.artboards[2];
    expect(patchedFirst && patchedThird).toBeTruthy();
    if (!patchedFirst || !patchedThird) return;

    // Untouched artboards retain reference identity
    expect(patched.artboards[1]).toBe(topology.artboards[1]);
    expect(patched.artboards[3]).toBe(topology.artboards[3]);
    expect(patchedFirst.value.approval?.status).toBe('approved');
    expect(patchedThird.value.approval?.note).toBe('Поправить сетку');

    // Render descriptor ignores approval metadata so canvas preview cache stays warm
    expect(artboardDescriptor(patchedFirst.value)).toBe(artboardDescriptor(firstBoard.value));
    expect(artboardDescriptor(patchedThird.value)).toBe(artboardDescriptor(thirdBoard.value));
  });

  it('selects the next pending_approval artboard on approve, wraps from last to first, and returns null when none remain', () => {
    const queue = [
      { artboardId: 'board-1' },
      { artboardId: 'board-2' },
      { artboardId: 'board-3' },
    ];
    expect(nextPendingArtboardId(queue, 'board-1')).toBe('board-2');
    expect(nextPendingArtboardId(queue, 'board-2')).toBe('board-3');
    expect(nextPendingArtboardId(queue, 'board-3')).toBe('board-1');
    expect(nextPendingArtboardId(queue, 'board-other')).toBe('board-1');
    expect(nextPendingArtboardId([{ artboardId: 'board-1' }], 'board-1')).toBeNull();
    expect(nextPendingArtboardId([], 'board-1')).toBeNull();
  });

  it('advances deterministically across multi-page optimistic and patched approvals without re-selecting approved boards', () => {
    let topology: Topology = {
      canvases: [
        { path: 'c1', value: { schemaVersion: 1, id: 'canvas-mvp', name: 'Example workspace', pagePaths: ['p1', 'p2', 'p3'], order: 0 } },
      ],
      pages: [
        { path: 'p1', value: { schemaVersion: 1, id: 'page-1', canvasId: 'canvas-mvp', name: '01 · Start', artboardPaths: ['a1', 'a2'], order: 0 } },
        { path: 'p2', value: { schemaVersion: 1, id: 'page-2', canvasId: 'canvas-mvp', name: '02 · Bots', artboardPaths: ['a3', 'a4'], order: 1 } },
        { path: 'p3', value: { schemaVersion: 1, id: 'page-3', canvasId: 'canvas-mvp', name: '03 · Done', artboardPaths: ['a5'], order: 2 } },
      ],
      artboards: [
        {
          path: 'a1',
          value: {
            schemaVersion: 1, id: 'b1', pageId: 'page-1', name: 'B01', order: 0,
            position: { x: 0, y: 0 }, viewport: { width: 1200, height: 800 }, theme: 'dark',
            entrypoint: { kind: 'html', path: 'src/1.html' }, scenario: { id: 'default' },
            approval: { status: 'pending_approval', updatedAt: '2026-11-26T10:04:00.000Z' },
          },
        },
        {
          path: 'a2',
          value: {
            schemaVersion: 1, id: 'b2', pageId: 'page-1', name: 'B02', order: 1,
            position: { x: 1400, y: 0 }, viewport: { width: 1200, height: 800 }, theme: 'dark',
            entrypoint: { kind: 'html', path: 'src/2.html' }, scenario: { id: 'default' },
            approval: { status: 'pending_approval', updatedAt: '2026-11-26T10:03:00.000Z' },
          },
        },
        {
          path: 'a3',
          value: {
            schemaVersion: 1, id: 'b3', pageId: 'page-2', name: 'B03', order: 0,
            position: { x: 0, y: 0 }, viewport: { width: 1200, height: 800 }, theme: 'dark',
            entrypoint: { kind: 'html', path: 'src/3.html' }, scenario: { id: 'default' },
            approval: { status: 'pending_approval', updatedAt: '2026-11-26T10:02:00.000Z' },
          },
        },
        {
          path: 'a4',
          value: {
            schemaVersion: 1, id: 'b4', pageId: 'page-2', name: 'B04', order: 1,
            position: { x: 1400, y: 0 }, viewport: { width: 1200, height: 800 }, theme: 'dark',
            entrypoint: { kind: 'html', path: 'src/4.html' }, scenario: { id: 'default' },
            approval: { status: 'pending_approval', updatedAt: '2026-11-26T10:01:00.000Z' },
          },
        },
        {
          path: 'a5',
          value: {
            schemaVersion: 1, id: 'b5', pageId: 'page-3', name: 'B05', order: 0,
            position: { x: 0, y: 0 }, viewport: { width: 1200, height: 800 }, theme: 'dark',
            entrypoint: { kind: 'html', path: 'src/5.html' }, scenario: { id: 'default' },
            approval: { status: 'in_progress', updatedAt: '2026-11-26T10:00:00.000Z' },
          },
        },
      ],
    };

    const optimistic = new Map<string, NonNullable<ReturnType<typeof buildOptimisticApprovalItem>>>();
    const approveAndAdvance = (artboardId: string): string | null => {
      const before = deriveApprovalSections(topology, optimistic);
      const next = nextPendingArtboardId(before.pending, artboardId);
      const item = buildOptimisticApprovalItem(topology, artboardId, 'approved');
      if (item) optimistic.set(artboardId, item);
      return next;
    };

    // Approve b1 (page-1) -> b2 (page-1), then b2 -> b3 (page-2)
    expect(approveAndAdvance('b1')).toBe('b2');
    expect(approveAndAdvance('b2')).toBe('b3');

    // Simulate server commit for b1 completing before b3 is clicked: patch topology BEFORE deleting optimistic entry
    const committedB1 = optimistic.get('b1')!;
    topology = patchTopologyApprovals(topology, [committedB1]);
    optimistic.delete('b1');

    // Next click on b3 must advance to b4 (never back to b1)
    expect(approveAndAdvance('b3')).toBe('b4');
    const afterThree = deriveApprovalSections(topology, optimistic);
    expect(afterThree.pending.map((item) => item.artboardId)).toEqual(['b4']);

    // Approving an in_progress board (b5) while b4 is still pending advances to b4 (1 / 1)
    expect(approveAndAdvance('b5')).toBe('b4');
    expect(approveAndAdvance('b4')).toBeNull();
  });
});
