import { describe, expect, it } from 'vitest';
import type { Artboard } from '../../src/contracts/project.js';
import type { DomNode } from '../../src/contracts/render.js';
import type { Topology } from '../../src/ui/models.js';
import { artboardDescriptor } from '../../src/ui/canvas-render-state.js';
import {
  buildArtboardNameMap,
  buildPreviewTransitionRules,
  groupTargetArtboards,
  patchTopologyTransitions,
  popTransitionHistory,
  pushTransitionHistory,
  resolveSelectedNodeTransition,
} from '../../src/ui/transitions/transitionUtils.js';

function makeArtboard(id: string, pageId: string, name: string, order: number): Artboard {
  return {
    schemaVersion: 1,
    id,
    pageId,
    name,
    order,
    position: { x: order * 1200, y: 0 },
    viewport: { width: 1120, height: 800 },
    theme: 'light',
    entrypoint: { kind: 'html', path: 'src/landing.html' },
    scenario: { id: 'default' },
  };
}

function makeTopology(): Topology {
  return {
    canvases: [
      { path: 'c1', value: { schemaVersion: 1, id: 'canvas-landing', name: 'Landing', pagePaths: [], order: 0 } },
      { path: 'c2', value: { schemaVersion: 1, id: 'canvas-app', name: 'Client app', pagePaths: [], order: 1 } },
    ],
    pages: [
      { path: 'p1', value: { schemaVersion: 1, id: 'page-landing', canvasId: 'canvas-landing', name: 'Overview', artboardPaths: [], order: 0 } },
      { path: 'p2', value: { schemaVersion: 1, id: 'page-app', canvasId: 'canvas-app', name: 'Inbox', artboardPaths: [], order: 0 } },
    ],
    artboards: [
      { path: 'a1', value: makeArtboard('ab-landing', 'page-landing', 'Landing desktop', 0) },
      { path: 'a2', value: makeArtboard('ab-mobile', 'page-landing', 'Landing mobile', 1) },
      { path: 'a3', value: makeArtboard('ab-app', 'page-app', 'App inbox', 0) },
    ],
  };
}

const makeNode = (id: string, nodeId?: string, instanceId?: string): DomNode => ({
  id,
  ...(nodeId ? { nodeId } : {}),
  ...(instanceId ? { instanceId } : {}),
  tag: 'button',
  text: 'Click',
  rect: { x: 0, y: 0, width: 100, height: 40 },
  tokens: [],
  mapping: 'unknown',
});

describe('screen transition UI helpers', () => {
  it('ignores transitions metadata in artboardDescriptor so live iframes stay mounted', () => {
    const board = makeArtboard('ab-landing', 'page-landing', 'Landing desktop', 0);
    const withTransitions: Artboard = {
      ...board,
      transitions: [{ id: 'tr-1', nodeId: 'cta', targetArtboardId: 'ab-app' }],
    };
    expect(artboardDescriptor(withTransitions)).toBe(artboardDescriptor(board));
  });

  it('patches topology transitions in place and builds preview transition rules', () => {
    const topology = makeTopology();
    const patched = patchTopologyTransitions(topology, [
      {
        artboardId: 'ab-landing',
        transitions: [{ id: 'tr-1', nodeId: 'hero-btn', targetArtboardId: 'ab-app', label: 'Start' }],
      },
    ]);
    const landing = patched.artboards[0]?.value;
    expect(landing?.transitions).toHaveLength(1);
    const names = buildArtboardNameMap(patched);
    const rules = buildPreviewTransitionRules(landing!, names);
    expect(rules).toEqual([
      { id: 'tr-1', nodeId: 'hero-btn', targetArtboardId: 'ab-app', targetName: 'App inbox', label: 'Start' },
    ]);

    const cleared = patchTopologyTransitions(patched, [{ artboardId: 'ab-landing', transitions: [] }]);
    expect(cleared.artboards[0]?.value.transitions).toBeUndefined();
  });

  it('resolves selected node transition by id, nodeId/instanceId, selector, and ancestor nodeId', () => {
    const list = [
      { id: 'tr-1', nodeId: 'hero-primary', targetArtboardId: 'ab-app' },
      { id: 'tr-2', nodeId: 'row-open', instanceId: 'team-a', targetArtboardId: 'ab-mobile' },
      { id: 'tr-3', selector: 'header > a.brand', targetArtboardId: 'ab-app' },
    ];
    expect(resolveSelectedNodeTransition(list, makeNode('d1', 'hero-primary-control'), [makeNode('d0', 'hero-primary')])?.id).toBe('tr-1');
    expect(resolveSelectedNodeTransition(list, makeNode('d2', 'row-open', 'team-a'), [])?.id).toBe('tr-2');
    expect(resolveSelectedNodeTransition(list, makeNode('d3', 'row-open', 'team-b'), [])).toBeNull();
    expect(resolveSelectedNodeTransition(list, makeNode('d4'), [], { selector: 'header > a.brand' })?.id).toBe('tr-3');
    expect(resolveSelectedNodeTransition(list, makeNode('d5'), [], { matchedTransitionId: 'tr-3' })?.id).toBe('tr-3');
  });

  it('groups and filters target artboards by canvas and page, excluding current artboard', () => {
    const topology = makeTopology();
    const all = groupTargetArtboards(topology, 'ab-landing', '');
    expect(all.map((g) => g.label)).toEqual(['Landing · Overview', 'Client app · Inbox']);
    expect(all.flatMap((g) => g.artboards.map((a) => a.artboardId))).toEqual(['ab-mobile', 'ab-app']);

    const filtered = groupTargetArtboards(topology, 'ab-landing', 'inbox');
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.artboards[0]?.artboardId).toBe('ab-app');
  });

  it('manages transition navigation history cleanly', () => {
    const e1 = { artboardId: 'ab-landing', artboardName: 'Landing', canvasId: 'c1', pageId: 'p1' };
    const e2 = { artboardId: 'ab-app', artboardName: 'App', canvasId: 'c2', pageId: 'p2' };
    let history = pushTransitionHistory([], e1);
    history = pushTransitionHistory(history, e1); // dedupe consecutive
    expect(history).toHaveLength(1);
    history = pushTransitionHistory(history, e2);
    expect(history).toHaveLength(2);
    const popped = popTransitionHistory(history);
    expect(popped.previous?.artboardId).toBe('ab-app');
    expect(popped.rest).toHaveLength(1);
  });
});
