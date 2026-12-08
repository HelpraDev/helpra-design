import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDemoProject, createWorkspaceService, type ProjectWorkspace } from '../../src/project/index.js';
import { createDesignService, type DesignService } from '../../src/system/index.js';
import * as snapshots from '../../src/system/snapshot.js';
import { historyPrefix } from '../../src/project/revisions.js';

let directory: string;
let root: string;
let workspace: ProjectWorkspace;
let design: DesignService;
let workingCopyId: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'design-system-'));
  root = path.join(directory, 'project');
  await createDemoProject(root);
  workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
  workingCopyId = (await workspace.openProject({ rootPath: root })).workingCopyId;
  design = createDesignService(workspace);
});
afterEach(async () => { await workspace.close(); await rm(directory, { recursive: true, force: true }); });

describe('shared design service', () => {
  it('reads canonical system metadata without indexing malformed unrelated source', async () => {
    const before = await design.getSystem(workingCopyId);
    await writeFile(path.join(root, 'src/unrelated.tsx'), 'export const malformed = <');
    const index = vi.spyOn(snapshots, 'indexSnapshot').mockImplementation(() => { throw new Error('Metadata must not build usage coverage'); });
    try {
      const result = await design.getSystem(workingCopyId);
      expect(index).not.toHaveBeenCalled();
      expect(result.system).toEqual(before.system);
      expect(result.tokenBuild).toEqual(before.tokenBuild);
      expect(result.tokenBuild.passed).toBe(true);
      expect(result.rules).toEqual(before.rules);
      expect(result.components.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(before.components.toSorted((a, b) => a.id.localeCompare(b.id)));
      expect(result.contentRevision).not.toBe(before.contentRevision);
      expect(result.coverage).toMatchObject({ complete: false, known: 1 + 3 + 13 + before.components.length, unknown: 1 });
      expect(result.coverage.warnings).toEqual([expect.objectContaining({ code: 'usage_coverage_not_built', severity: 'warning' })]);
    } finally { index.mockRestore(); }
  });

  it('metadata reads the selected saved revision and preserves failed token diagnostics', async () => {
    const original = await design.getSystem(workingCopyId);
    await workspace.ensureSnapshot(workingCopyId, original.contentRevision);
    const file = await workspace.readFile(workingCopyId, 'design-system/tokens/semantic.light.tokens.json');
    await writeFile(path.join(root, file.path), '{broken json');
    const historical = await design.getSystem(workingCopyId, original.contentRevision, 'metadata');
    expect(historical.system).toEqual(original.system);
    expect(historical.contentRevision).toBe(original.contentRevision);
    expect(historical.tokenSummary).toMatchObject({ passed: true });
    const current = await design.getSystem(workingCopyId, undefined, 'metadata');
    expect(current).not.toHaveProperty('tokenBuild');
    expect(current.tokenSummary).toMatchObject({ passed: false, themes: expect.arrayContaining([expect.objectContaining({ theme: 'light', passed: false, diagnostics: expect.arrayContaining([expect.objectContaining({ severity: 'error' })]) })]) });
    await expect(design.getSystem(workingCopyId, `sha256:${'f'.repeat(64)}`, 'metadata')).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  });

  it('retains snapshot diagnostics in its explicitly incomplete metadata coverage', async () => {
    const snapshot = await snapshots.readDesignSnapshot(workspace, workingCopyId);
    const diagnostic = { code: 'metadata_warning', message: 'Preserved snapshot warning', severity: 'warning' as const };
    const read = vi.spyOn(snapshots, 'readDesignSnapshot').mockResolvedValueOnce({ ...snapshot, diagnostics: [diagnostic] });
    try {
      const result = await design.getSystem(workingCopyId);
      expect(result.coverage).toMatchObject({ complete: false, unknown: 2 });
      expect(result.coverage.warnings).toEqual([diagnostic, expect.objectContaining({ code: 'usage_coverage_not_built' })]);
    } finally { read.mockRestore(); }
  });

  it('still rejects unrelated saved-source tampering before returning system metadata', async () => {
    const revision = await workspace.revision(workingCopyId);
    await workspace.ensureSnapshot(workingCopyId, revision.contentRevision);
    await writeFile(path.join(root, historyPrefix(revision.contentRevision), 'files/src/landing.html'), 'tampered saved bytes');
    await expect(design.getSystem(workingCopyId)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    await expect(design.getSystem(workingCopyId, revision.contentRevision, 'metadata')).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  });

  it('keeps deep source indexing in usage, context, inspection, preflight and validation operations', async () => {
    const index = vi.spyOn(snapshots, 'indexSnapshot');
    try {
      const metadata = await design.getSystem(workingCopyId);
      expect(index).not.toHaveBeenCalled();
      await design.findUsages({ workingCopyId });
      expect(index).toHaveBeenCalledTimes(1);
      await design.getContext({ workingCopyId });
      expect(index).toHaveBeenCalledTimes(2);
      await design.inspect({ workingCopyId, artboardId: 'artboard-landing-desktop' });
      expect(index).toHaveBeenCalledTimes(3);
      await design.preflightChange({ workingCopyId, expectedRevision: metadata.contentRevision, changeScope: { kind: 'project' }, requirements: [], threadRefs: [] });
      expect(index).toHaveBeenCalledTimes(4);
      await design.validate({ workingCopyId });
      expect(index).toHaveBeenCalledTimes(5);
    } finally { index.mockRestore(); }
  });

  it('rejects current and frozen project identities that differ from the registered working copy', async () => {
    const manifestPath = path.join(root, 'design.manifest.json');
    const original = await readFile(manifestPath, 'utf8');
    await writeFile(manifestPath, JSON.stringify({ ...JSON.parse(original), projectId: 'project-other' }));
    const mismatched = await workspace.revision(workingCopyId);
    await workspace.ensureSnapshot(workingCopyId, mismatched.contentRevision);
    await expect(design.getContext({ workingCopyId })).rejects.toMatchObject({ code: 'source_conflict' });
    await writeFile(manifestPath, original);
    const getProject = vi.spyOn(workspace, 'getProject');
    const revision = vi.spyOn(workspace, 'revision');
    try {
      await expect(design.getContext({ workingCopyId, contentRevision: mismatched.contentRevision })).rejects.toMatchObject({ code: 'source_conflict' });
      expect(getProject).not.toHaveBeenCalled();
      expect(revision).not.toHaveBeenCalled();
    } finally { getProject.mockRestore(); revision.mockRestore(); }
  });

  it('compiles saved tokens without scanning or substituting broken current source', async () => {
    const snapshot = await workspace.revision(workingCopyId);
    await workspace.ensureSnapshot(workingCopyId, snapshot.contentRevision);
    const before = await design.compileTokens(workingCopyId, 'light', snapshot.contentRevision);
    await writeFile(path.join(root, 'design.manifest.json'), '{broken current manifest');
    await rm(path.join(root, 'src/landing.html'));
    const getProject = vi.spyOn(workspace, 'getProject');
    const revision = vi.spyOn(workspace, 'revision');
    try {
      const historical = await design.compileTokens(workingCopyId, 'light', snapshot.contentRevision);
      expect(historical).toEqual(before);
      expect(historical.passed).toBe(true);
      expect(getProject).not.toHaveBeenCalled();
      expect(revision).not.toHaveBeenCalled();
      expect(await readFile(path.join(root, `.system/cache/tokens/${snapshot.contentRevision.slice(7)}-light.css`), 'utf8')).toBe(historical.css);
    } finally { getProject.mockRestore(); revision.mockRestore(); }
  });

  it('compiles actual project JSON into cache only, without changing source revision', async () => {
    const before = await workspace.revision(workingCopyId);
    const result = await design.compileTokens(workingCopyId, 'light');
    expect(result.passed).toBe(true);
    expect(result.css).toContain('--hd-semantic-color-primary:');
    const cacheFiles = await readdir(path.join(root, '.system/cache/tokens'));
    expect(cacheFiles).toEqual([`${before.contentRevision.slice(7)}-light.css`]);
    expect(await readFile(path.join(root, '.system/cache/tokens', cacheFiles[0] ?? ''), 'utf8')).toBe(result.css);
    expect((await workspace.revision(workingCopyId)).contentRevision).toBe(before.contentRevision);
    const context = await design.getContext({ workingCopyId, include: ['rules'] });
    expect(context.topology.canvases).toHaveLength(3);
    expect(context.topology.artboards).toHaveLength(9);
    expect(context.rules).toHaveLength(13);
  });

  it('separates draft rules/source usages from actual visual validation evidence', async () => {
    const report = await design.validate({ workingCopyId, scope: { kind: 'component', componentId: 'component-button' }, artboardIds: ['artboard-landing-desktop'], visual: true });
    expect(report.passed).toBe(true);
    expect(report.checks.find(check => check.name === 'rules')?.status).toBe('incomplete');
    expect(report.checks.find(check => check.name === 'visual')?.status).toBe('incomplete');
    expect(report.usageCoverage.visualChecked).toEqual([]);
    expect(report.usageCoverage.updated).toEqual(report.usageCoverage.found);
    expect(report.usageCoverage.found.length).toBeGreaterThan(0);
    expect(report.visualCoverage?.requiredCanvasIds.toSorted()).toEqual(['canvas-admin', 'canvas-app', 'canvas-landing']);
    expect(await design.getValidation(workingCopyId, report.id)).toEqual(report);
    await expect(design.recordVisualEvidence({ workingCopyId, validationId: report.id, captures: [{ captureId: 'capture:x', renderId: 'render:x', artboardId: 'artboard-landing-desktop', contentRevision: `sha256:${'f'.repeat(64)}` }] })).rejects.toMatchObject({ code: 'validation_stale' });
    // This internal port is called by the dispatcher only after trusted renderer lookup.
    const visual = await design.recordVisualEvidence({ workingCopyId, validationId: report.id, captures: [{ captureId: 'capture:trusted-test', renderId: 'render:trusted-test', artboardId: 'artboard-landing-desktop', contentRevision: report.contentRevision }] });
    expect(visual.checks.find(check => check.name === 'visual')?.status).toBe('incomplete');
    expect(visual.visualCoverage?.missingCanvasIds.toSorted()).toEqual(['canvas-admin', 'canvas-app']);
    expect(visual.usageCoverage.visualChecked.length).toBeGreaterThan(0);
    expect(visual.usageCoverage.visualChecked.length).toBeLessThan(visual.usageCoverage.found.length);
    expect(visual.checks.find(check => check.name === 'visual')?.diagnostics[0]?.code).toBe('representative_visual_coverage');
    expect((await design.getValidation(workingCopyId, report.id)).captureIds).toEqual(['capture:trusted-test']);
    const acrossCanvases = await design.recordVisualEvidence({ workingCopyId, validationId: report.id, captures: ['app', 'admin'].map(name => ({ captureId: `capture:${name}`, renderId: `render:${name}`, artboardId: `artboard-${name}-desktop`, contentRevision: report.contentRevision })) });
    expect(acrossCanvases.checks.find(check => check.name === 'visual')?.status).toBe('passed');
    expect(acrossCanvases.visualCoverage?.missingCanvasIds).toEqual([]);
  });

  it('rejects invented and malformed persisted validation receipts', async () => {
    await expect(design.getValidation(workingCopyId, 'validation-missing')).rejects.toMatchObject({ code: 'missing_reference' });
    await workspace.writeMetadata(workingCopyId, '.system/review/validation/validation-forged.json', JSON.stringify({ id: 'validation-forged', workingCopyId, passed: true, checks: [] }));
    await expect(design.getValidation(workingCopyId, 'validation-forged')).rejects.toMatchObject({ code: 'validation_incomplete' });
  });

  it('preflights contradictions and local overrides without writing source', async () => {
    const current = await workspace.revision(workingCopyId);
    const input = { workingCopyId, expectedRevision: current.contentRevision, changeScope: { kind: 'variant' as const, componentId: 'component-button', variant: 'primary' }, threadRefs: [] };
    const plan = await design.preflightChange({ ...input, requirements: [{ threadId: 'a', threadVersion: 1, property: 'padding', value: 12 }, { threadId: 'b', threadVersion: 2, property: 'padding', value: 16 }] });
    expect(plan.conflicts).toHaveLength(1);
    expect(plan.impact.artboardIds).toContain('artboard-admin-desktop');
    const file = await workspace.readFile(workingCopyId, 'src/landing.html');
    await expect(design.preflightChange({ ...input, requirements: [], changes: [{ path: file.path, expectedHash: file.hash, content: file.content.replace('data-design-id="hero-primary"', 'style="padding:2px" data-design-id="hero-primary"') }] })).rejects.toMatchObject({ code: 'invalid_input' });
    expect((await workspace.readFile(workingCopyId, file.path)).hash).toBe(file.hash);
    await expect(design.preflightChange({ ...input, expectedRevision: `sha256:${'f'.repeat(64)}`, requirements: [] })).rejects.toMatchObject({ code: 'source_conflict' });
  });

  it('maps unique explicit HTML nodes and keeps unknown mapping honest', async () => {
    const exact = await design.inspect({ workingCopyId, artboardId: 'artboard-landing-desktop', nodeId: 'hero-primary' });
    expect(exact.mappingStatus).toBe('exact');
    expect(exact.component?.id).toBe('component-button');
    expect(exact.source?.path).toBe('src/landing.html');
    expect(exact.source?.line).toBe(1);
    const unknown = await design.inspect({ workingCopyId, artboardId: 'artboard-landing-desktop', nodeId: 'runtime-child', componentId: 'component-button' });
    expect(unknown.mappingStatus).toBe('nearest-component');
    expect(unknown.source).not.toHaveProperty('line');
  });

  it('rejects decoded base64 overrides and insufficient shared source scope before writes', async () => {
    const current = await workspace.revision(workingCopyId);
    const file = await workspace.readFile(workingCopyId, 'src/landing.html');
    const content = file.content.replace('data-design-id="hero-primary"', 'style="padding:2px" data-design-id="hero-primary"');
    const shared = { workingCopyId, expectedRevision: current.contentRevision, changeScope: { kind: 'component' as const, componentId: 'component-button' }, requirements: [], threadRefs: [] };
    await expect(design.preflightChange({ ...shared, changes: [{ path: file.path, expectedHash: file.hash, content: Buffer.from(content).toString('base64'), encoding: 'base64' }] })).rejects.toMatchObject({ code: 'invalid_input' });
    for (const path of ['components/button/button.css', 'components/button/component.json', 'components/button/README.md', 'design-system/tokens/foundation.tokens.json']) {
      const source = await workspace.readFile(workingCopyId, path);
      await expect(design.preflightChange({ ...shared, changeScope: { kind: 'artboard', artboardId: 'artboard-landing-desktop' }, changes: [{ path, expectedHash: source.hash, content: source.content + '\n' }] })).rejects.toMatchObject({ code: 'invalid_input' });
    }
    expect((await workspace.readFile(workingCopyId, file.path)).hash).toBe(file.hash);
  });

  it('includes dark-only alias edges in token usages, preflight and validation impact', async () => {
    const foundation = await workspace.readFile(workingCopyId, 'design-system/tokens/foundation.tokens.json');
    const dark = await workspace.readFile(workingCopyId, 'design-system/tokens/semantic.dark.tokens.json');
    const foundationJson = JSON.parse(foundation.content);
    foundationJson.foundation.color.darkOnly = { $type: 'color', $value: { colorSpace: 'srgb', components: [0, 0, 0] } };
    const darkJson = JSON.parse(dark.content);
    darkJson.semantic.color.text.$value = '{foundation.color.darkOnly}';
    const before = await workspace.revision(workingCopyId);
    await workspace.applyFiles({ workingCopyId, operationId: 'dark-alias', expectedRevision: before.contentRevision, changeScope: { kind: 'project' }, changes: [{ path: foundation.path, expectedHash: foundation.hash, content: JSON.stringify(foundationJson) }, { path: dark.path, expectedHash: dark.hash, content: JSON.stringify(darkJson) }] });
    const current = await workspace.revision(workingCopyId);
    const scope = { kind: 'token' as const, tokenPath: 'foundation.color.darkOnly' };
    const plan = await design.preflightChange({ workingCopyId, expectedRevision: current.contentRevision, changeScope: scope, requirements: [], threadRefs: [] });
    expect(plan.impact.artboardIds).toContain('artboard-admin-desktop');
    expect((await design.findUsages({ workingCopyId, tokenPath: scope.tokenPath })).usages.length).toBeGreaterThan(0);
    expect((await design.validate({ workingCopyId, scope })).usageCoverage.found.length).toBeGreaterThan(0);
  });

  it('does not credit an unrelated blank artboard as a representative shared usage', async () => {
    const page = await workspace.readFile(workingCopyId, 'canvases/landing/pages/main/page.json');
    const original = await workspace.readFile(workingCopyId, 'canvases/landing/pages/main/artboards/desktop/artboard.json');
    const pageJson = JSON.parse(page.content);
    const blankPath = 'canvases/landing/pages/main/artboards/blank/artboard.json';
    pageJson.artboardPaths.push(blankPath);
    const blankJson = { ...JSON.parse(original.content), id: 'artboard-blank', entrypoint: { kind: 'html', path: 'src/blank.html' } };
    const revision = await workspace.revision(workingCopyId);
    await workspace.applyFiles({ workingCopyId, operationId: 'blank-board', expectedRevision: revision.contentRevision, changeScope: { kind: 'project' }, changes: [{ path: page.path, expectedHash: page.hash, content: JSON.stringify(pageJson) }, { path: blankPath, expectedHash: null, content: JSON.stringify(blankJson) }, { path: 'src/blank.html', expectedHash: null, content: '<h1>Unrelated</h1>' }] });
    const report = await design.validate({ workingCopyId, scope: { kind: 'component', componentId: 'component-button' }, visual: true });
    const result = await design.recordVisualEvidence({ workingCopyId, validationId: report.id, captures: ['artboard-blank', 'artboard-app-desktop', 'artboard-admin-desktop'].map(artboardId => ({ captureId: `capture:${artboardId}`, renderId: `render:${artboardId}`, artboardId, contentRevision: report.contentRevision })) });
    expect(result.visualCoverage?.missingCanvasIds).toEqual(['canvas-landing']);
    expect(result.checks.find(check => check.name === 'visual')?.status).toBe('incomplete');
  });
});
