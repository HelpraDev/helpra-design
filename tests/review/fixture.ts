import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { DesignError } from '../../src/contracts/common.js';
import type { ProjectContext, WorkspaceService } from '../../src/contracts/project.js';
import type { CaptureRef, DomNode, RenderRecord } from '../../src/contracts/render.js';
import type { CreateThreadInput, ReviewEvidencePort } from '../../src/contracts/review.js';
import { VALIDATION_CHECK_NAMES, type ValidationReport } from '../../src/contracts/system.js';
import { createReviewService } from '../../src/review/index.js';

export const rev = (content: string): string => `sha256:${createHash('sha256').update(content).digest('hex')}`;
export const revision = rev('before');
export const nextRevision = rev('after');
export const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
export const node = (nodeId: string, instanceId?: string, x = 10): DomNode => ({ id: `${nodeId}:${instanceId ?? ''}`, nodeId, ...(instanceId ? { instanceId } : {}), tag: 'button', text: 'Continue', rect: { x, y: 20, width: 100, height: 40 }, tokens: [], mapping: 'unknown' });
export const render = (renderId = 'render_before', contentRevision = revision): RenderRecord => ({ renderId, contentRevision, projectId: 'project_one', workingCopyId: 'wc_one', artboardId: 'board_one', theme: 'light', scenario: 'default', viewport: { width: 800, height: 600 }, rendererVersion: 'test', dependencyDigest: rev('deps'), status: 'ready', channelId: 'channel_one', diagnostics: [], createdAt: new Date().toISOString() });
export const capture = (record: RenderRecord, id = 'capture_one'): CaptureRef => ({ id, mimeType: 'image/png', width: 800, height: 600, contentRevision: record.contentRevision, renderId: record.renderId, artboardId: record.artboardId, theme: record.theme, scenario: record.scenario, viewport: record.viewport, scale: 1, mode: 'scenario-replay', reproducible: true, warnings: [], resource: { id, url: `/api/resources/${id}` }, sha256: `sha256:${createHash('sha256').update(png).digest('hex')}` });
export const report = (contentRevision = revision): ValidationReport => ({ id: 'validation_one', workingCopyId: 'wc_one', contentRevision, createdAt: new Date(Date.now() + 10).toISOString(), scope: { kind: 'artboard', artboardId: 'board_one' }, checks: VALIDATION_CHECK_NAMES.map((name) => ({ name, status: 'passed', diagnostics: [] })), usageCoverage: { found: [], updated: [], visualChecked: [], unknown: [] }, captureIds: ['capture_one'], visualCoverage: { requiredCanvasIds: ['canvas_one'], capturedCanvasIds: ['canvas_one'], missingCanvasIds: [] }, passed: true });

export async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'helpra-review-'));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/source.txt'), 'before');
  let projectRoot = root;
  let currentRevision = revision;
  let nodes = [node('button_one')];
  let beforeValidation: (() => Promise<void>) | undefined;
  const snapshots = new Set<string>();
  const renders = new Map<string, RenderRecord>([['render_before', render()]]);
  const captures = new Map<string, CaptureRef>();
  const reports = new Map<string, ValidationReport>();
  const context = (): ProjectContext => ({ projectId: 'project_one', workingCopyId: 'wc_one', rootPath: projectRoot, manifest: { schemaVersion: 1, projectId: 'project_one', name: 'Review test', designSystem: 'design-system/system.json', components: 'components', canvases: [], sourceRoots: ['src'], assetRoots: [] }, contentRevision: currentRevision, diagnostics: [] });
  const revisionRecord = () => ({ contentRevision: currentRevision, createdAt: new Date().toISOString(), files: [{ path: 'src/source.txt', hash: rev(currentRevision), size: 6 }], coverage: { complete: true, known: 1, unknown: 0, warnings: [] } });
  const unsupported = async (): Promise<never> => { throw new Error('Not part of review fixture'); };
  const buildFixtureSnapshot = (value: string) => {
    const boardIds = new Set<string>(['board_one', ...Array.from(renders.values(), (item) => item.artboardId)]);
    const artboardPaths: string[] = [];
    const files = new Map<string, Uint8Array>();
    const encode = (doc: unknown) => new TextEncoder().encode(JSON.stringify(doc));
    for (const [index, artboardId] of [...boardIds].entries()) {
      const boardPath = `canvases/canvas_one/pages/page_one/artboards/${artboardId}/artboard.json`;
      artboardPaths.push(boardPath);
      files.set(boardPath, encode({
        schemaVersion: 1, id: artboardId, pageId: 'page_one', name: artboardId, order: index,
        position: { x: 0, y: 0 }, viewport: { width: 800, height: 600 }, theme: 'light',
        entrypoint: { kind: 'html', path: 'src/source.txt' }, scenario: { id: 'default' },
      }));
    }
    const pagePath = 'canvases/canvas_one/pages/page_one/page.json';
    const canvasPath = 'canvases/canvas_one/canvas.json';
    files.set(pagePath, encode({ schemaVersion: 1, id: 'page_one', canvasId: 'canvas_one', name: 'Page One', order: 0, artboardPaths }));
    files.set(canvasPath, encode({ schemaVersion: 1, id: 'canvas_one', name: 'Canvas One', order: 0, pagePaths: [pagePath] }));
    files.set('design.manifest.json', encode({
      schemaVersion: 1, projectId: 'project_one', name: 'Review test',
      designSystem: 'design-system/system.json', components: 'components',
      canvases: [canvasPath], sourceRoots: ['src'], assetRoots: [],
    }));
    files.set('design.lock.json', encode({
      schemaVersion: 1,
      renderer: { name: 'helpra-web', version: '1.0.0' },
      tokenProfile: 'dtcg-2025.10-core-v1',
      dependencies: {},
    }));
    const members = new Map([...files.entries()].map(([filePath, bytes]) => [
      filePath,
      { path: filePath, hash: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, size: bytes.length },
    ]));
    const readBytes = async (filePath: string) => {
      const bytes = files.get(filePath);
      if (bytes) return bytes;
      try {
        return await readFile(join(projectRoot, filePath));
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
          throw new DesignError('missing_reference', `Missing fixture snapshot file: ${filePath}`);
        }
        throw error;
      }
    };
    const record = { ...revisionRecord(), contentRevision: value, available: true as const };
    return {
      record,
      members,
      readBytes,
      readFile: async (filePath: string) => {
        const bytes = await readBytes(filePath);
        return {
          path: filePath,
          content: Buffer.from(bytes).toString('utf8'),
          hash: members.get(filePath)?.hash ?? rev(filePath),
        };
      },
    };
  };
  const workspace: WorkspaceService = {
    listWorkingCopies: async () => [{ workingCopyId: 'wc_one', projectId: 'project_one', rootPath: projectRoot, lastOpenedAt: new Date().toISOString() }],
    openProject: async () => context(), cloneProject: unsupported, getProjectRevision: async (id) => { if (id !== 'wc_one') throw new DesignError('project_not_registered', 'Unknown working copy'); return { project: context(), revision: revisionRecord() }; }, getProject: async (id) => { if (id !== 'wc_one') throw new DesignError('project_not_registered', 'Unknown working copy'); return context(); },
    readBytes: async (_id, path) => readFile(join(projectRoot, path)), writeMetadata: async (_id, path, content) => { await mkdir(dirname(join(projectRoot, path)), { recursive: true }); await writeFile(join(projectRoot, path), content); }, writeExport: unsupported, exportFiles: unsupported,
    readFile: async (_id, path) => ({ path, content: await readFile(join(projectRoot, path), 'utf8'), hash: rev('file') }),
    revision: async () => revisionRecord(), ensureSnapshot: async (_id, value) => { snapshots.add(value); return { ...revisionRecord(), contentRevision: value, available: true }; },
    getSnapshot: async (_id, value) => { if (!snapshots.has(value)) throw new DesignError('snapshot_unavailable', 'Fixture snapshot is unavailable'); return { ...revisionRecord(), contentRevision: value, available: true }; },
    readSnapshotBytes: async (_id, path, value) => { if (!snapshots.has(value)) throw new DesignError('snapshot_unavailable', 'Fixture snapshot is unavailable'); return readFile(join(projectRoot, path)); },
    openSnapshot: async (_id, value) => buildFixtureSnapshot(value ?? currentRevision),
    applyFiles: unsupported, restore: unsupported, onChange: () => () => undefined, close: async () => undefined,
  };
  const evidence: ReviewEvidencePort = {
    getRender: async (id) => { const found = renders.get(id); if (!found) throw new DesignError('render_not_found', 'Unknown render'); return found; },
    inspectDom: async ({ renderId }) => ({ renderId, contentRevision: (await evidence.getRender(renderId)).contentRevision, nodes, warnings: [], truncated: false, documentSize: { width: 800, height: 1400 } }),
    getCapture: async (id) => { const found = captures.get(id); if (!found) throw new DesignError('capture_unavailable', 'Unknown capture'); return found; },
    getValidation: async (_workingCopyId, id) => { await beforeValidation?.(); const found = reports.get(id); if (!found) throw new DesignError('validation_incomplete', 'Unknown report'); return found; },
    readResource: async () => ({ bytes: png, mimeType: 'image/png', name: 'capture.png' }),
    currentRender: async ({ artboardId, contentRevision = currentRevision }) => [...renders.values()].findLast((value) => value.artboardId === artboardId && value.contentRevision === contentRevision),
  };
  const firstCapture = capture(render());
  firstCapture.sha256 = `sha256:${createHash('sha256').update(png).digest('hex')}`;
  captures.set(firstCapture.id, firstCapture);
  reports.set('validation_one', report());
  const input: CreateThreadInput = { workingCopyId: 'wc_one', target: { projectId: 'project_one', artboardId: 'board_one', kind: 'node', nodeId: 'button_one' }, observed: { contentRevision: revision, renderId: 'render_before', theme: 'light', scenario: 'default', viewport: { width: 800, height: 600 }, scroll: { x: 0, y: 50 } }, body: 'Increase the button contrast' };
  return {
    root, workspace, evidence, input, snapshots, renders, captures, reports, service: createReviewService(workspace, { evidence }),
    setNodes: (value: DomNode[]) => { nodes = value; }, setRevision: (value: string) => { currentRevision = value; }, setRoot: (value: string) => { projectRoot = value; },
    onValidation: (value: (() => Promise<void>) | undefined) => { beforeValidation = value; },
  };
}
export type Fixture = Awaited<ReturnType<typeof setup>>;
export const addressedInput = (threadId: string, expectedThreadVersion = 1) => ({ workingCopyId: 'wc_one', threadId, expectedThreadVersion, contentRevision: revision, validationId: 'validation_one', captureIds: ['capture_one'], summary: 'Changed shared source and checked rendered result' });
