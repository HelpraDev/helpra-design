import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lstat, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SystemBrowserCatalog } from '../../src/contracts/system-browser.types.js';
import { createDemoProject } from '../../src/project/index.js';
import { designSystemTreeMembers, membersDigest } from '../../src/publication/digests.js';
import { seedTokenEditingSystem } from './design-system-token-fixture.js';
import { createService } from '../../src/service/index.js';
import { operationAllowed } from '../../src/service/operation-policy.js';
import { resolveOpenDsTokenState } from '../../src/ui/system/open-ds/openDsCatalogData.js';
import { buildScopedTokenCss } from '../../src/ui/system/open-ds/useOpenDsPersistence.js';

describe('design_set_design_system_tokens operation (local editor authorization, CAS, symlink confinement)', () => {
  let dir: string;
  let stateDir: string;
  let dsRoot: string;

  beforeEach(async () => {
    ({ dir, stateDir, dsRoot } = await seedTokenEditingSystem());
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('allows an agent editor and rejects untrusted human and publication writes', async () => {
    const localService = await createService({ stateDir, controlPort: 0, previewPort: 0 });
    try {
      await localService.workspace.registerDesignSystem({ rootPath: dsRoot });
      const browsed = await localService.operations.execute(
        'design_browse_design_system',
        { systemId: 'system-helpra', browser: { kind: 'catalog' } },
        { kind: 'human', trustedLocal: true },
      );
      if (!browsed.ok) throw new Error('expected browse ok');

      const payload = {
        systemId: 'system-helpra',
        expectedRevision: browsed.data.contentRevision,
        patches: [{ kind: 'spacing' as const, name: 'space-4', value: 20 }],
      };

      const agentAttempt = await localService.operations.execute('design_set_design_system_tokens', payload, {
        kind: 'agent',
        trustedLocal: false,
      });
      expect(agentAttempt.ok).toBe(true);

      const remoteHumanAttempt = await localService.operations.execute('design_set_design_system_tokens', payload, {
        kind: 'human',
        trustedLocal: false,
      });
      expect(remoteHumanAttempt.ok).toBe(false);
      if (!remoteHumanAttempt.ok) expect(remoteHumanAttempt.error.code).toBe('forbidden');

      expect(
        operationAllowed('design_set_design_system_tokens', { kind: 'human', trustedLocal: true }, 'server'),
      ).toBe(false);
      expect(
        operationAllowed('design_set_design_system_tokens', { kind: 'human', trustedLocal: true }, 'local'),
      ).toBe(true);
    } finally {
      await localService.close();
    }
  });

  it('persists simple token edits across foundation.tokens.json, tokens.json, and tokens.css with CAS and symlink safety', async () => {
    const service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
    const human = { kind: 'human' as const, trustedLocal: true };
    try {
      await service.workspace.registerDesignSystem({ rootPath: dsRoot });
      const initial = await service.operations.execute(
        'design_browse_design_system',
        { systemId: 'system-helpra', browser: { kind: 'catalog' } },
        human,
      );
      if (!initial.ok) throw new Error('expected initial browse ok');

      const saved = await service.operations.execute(
        'design_set_design_system_tokens',
        {
          systemId: 'system-helpra',
          expectedRevision: initial.data.contentRevision,
          patches: [
            { kind: 'color', name: 'accent', theme: 'dark', value: '#E27D60' },
            { kind: 'color', name: 'accent', theme: 'light', value: '#B85D3B' },
            { kind: 'fontFamily', name: 'font-ui', value: 'Inter, "Inter Cyrillic", sans-serif' },
            { kind: 'spacing', name: 'space-4', value: 24 },
            { kind: 'radius', name: 'radius-card', value: 18 },
            { kind: 'fontSize', name: 'font-size-body', value: 14 },
            { kind: 'fontWeight', name: 'font-weight-body', value: 600 },
            { kind: 'lineHeight', name: 'line-height-body', value: 1.6 },
            { kind: 'transition', name: 'motion-fast', value: 160 },
          ],
        },
        human,
      );
      expect(saved.ok).toBe(true);
      if (!saved.ok) throw new Error('expected save ok');
      expect(saved.data.contentRevision).not.toBe(initial.data.contentRevision);
      expect(saved.data.changedPaths).toEqual(
        expect.arrayContaining([
          'design-system/tokens/foundation.tokens.json',
          'design-system/tokens.json',
          'design-system/tokens.css',
        ]),
      );

      // Stale revision fails with source_conflict without overwriting persisted changes
      const stale = await service.operations.execute(
        'design_set_design_system_tokens',
        {
          systemId: 'system-helpra',
          expectedRevision: initial.data.contentRevision,
          patches: [{ kind: 'spacing', name: 'space-4', value: 99 }],
        },
        human,
      );
      expect(stale.ok).toBe(false);
      if (!stale.ok) expect(stale.error.code).toBe('source_conflict');

      const reloaded = await service.operations.execute(
        'design_browse_design_system',
        { systemId: 'system-helpra', browser: { kind: 'catalog' } },
        human,
      );
      if (!reloaded.ok || reloaded.data.browser.kind !== 'catalog') throw new Error('expected catalog');
      const cssText = await readFile(path.join(dsRoot, 'tokens.css'), 'utf8');
      const foundationJson = JSON.parse(await readFile(path.join(dsRoot, 'tokens/foundation.tokens.json'), 'utf8')) as unknown;
      const resolved = resolveOpenDsTokenState(reloaded.data.browser, {
        foundation: foundationJson,
        tokensCss: cssText,
      });

      expect(resolved.colors.accent).toEqual({ light: '#B85D3B', dark: '#E27D60' });
      expect(resolved.fontFamilies['font-ui']).toBe('Inter, "Inter Cyrillic", sans-serif');
      expect(resolved.spacing['space-4']).toBe(24);
      expect(resolved.radii['radius-card']).toBe(18);
      expect(resolved.fontSizes['font-size-body']).toBe(14);
      expect(resolved.fontWeights['font-weight-body']).toBe(600);
      expect(resolved.lineHeights['line-height-body']).toBe(1.6);
      expect(resolved.transitions['motion-fast']).toEqual({
        durationMs: 160,
        suffix: ' cubic-bezier(0.2, 0, 0, 1)',
      });

      // Symlink escape inside DS root is rejected
      const outsideTarget = path.join(dir, 'outside.css');
      await writeFile(outsideTarget, ':root {}\n');
      await unlink(path.join(dsRoot, 'tokens.css'));
      await symlink(outsideTarget, path.join(dsRoot, 'tokens.css'));

      const symlinkAttempt = await service.operations.execute(
        'design_set_design_system_tokens',
        {
          systemId: 'system-helpra',
          expectedRevision: saved.data.contentRevision,
          patches: [{ kind: 'spacing', name: 'space-4', value: 28 }],
        },
        human,
      );
      expect(symlinkAttempt.ok).toBe(false);
      if (!symlinkAttempt.ok) {
        expect(['forbidden_path', 'symlink_escape']).toContain(symlinkAttempt.error.code);
      }
      expect(await readFile(outsideTarget, 'utf8')).toBe(':root {}\n');
    } finally {
      await service.close();
    }
  });

  it('P1-1: rejects CSS injection payloads in fontFamily and sanitizes scoped preview CSS', async () => {
    const service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
    const human = { kind: 'human' as const, trustedLocal: true };
    try {
      await service.workspace.registerDesignSystem({ rootPath: dsRoot });
      const initial = await service.operations.execute(
        'design_browse_design_system',
        { systemId: 'system-helpra', browser: { kind: 'catalog' } },
        human,
      );
      if (!initial.ok) throw new Error('expected initial browse ok');
      const cssBefore = await readFile(path.join(dsRoot, 'tokens.css'), 'utf8');

      const payloads = [
        'Inter; background-image: url(https://attacker.example/x); /*',
        'Inter\n} body { color: red } :root { --x: 1',
        'Inter, expression(alert(1))',
        'Inter, @import url(evil.css)',
        'Inter\\003b color: red',
      ];
      for (const value of payloads) {
        const res = await service.operations.execute(
          'design_set_design_system_tokens',
          {
            systemId: 'system-helpra',
            expectedRevision: initial.data.contentRevision,
            patches: [{ kind: 'fontFamily', name: 'font-ui', value }],
          },
          human,
        );
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.code).toBe('invalid_input');
      }
      expect(await readFile(path.join(dsRoot, 'tokens.css'), 'utf8')).toBe(cssBefore);

      // Scoped preview CSS refuses to emit untrusted injected stacks
      const emptyCatalog: SystemBrowserCatalog = {
        kind: 'catalog',
        manifest: null,
        tokens: null,
        files: [],
        previews: [],
      };
      const poisonedState = resolveOpenDsTokenState(emptyCatalog, {});
      poisonedState.fontFamilies['font-ui'] = 'Inter; background: url(https://evil.example)';
      const scoped = buildScopedTokenCss('inst1', poisonedState);
      expect(scoped).not.toContain('evil.example');
      expect(scoped).not.toContain('--font-ui:');
    } finally {
      await service.close();
    }
  });

  it('P1-2: stores DS locks inside private stateDir/ds-locks and rejects symlinked lock directories', async () => {
    const service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
    const human = { kind: 'human' as const, trustedLocal: true };
    try {
      await service.workspace.registerDesignSystem({ rootPath: dsRoot });
      const initial = await service.operations.execute(
        'design_browse_design_system',
        { systemId: 'system-helpra', browser: { kind: 'catalog' } },
        human,
      );
      if (!initial.ok) throw new Error('expected browse ok');

      const saved = await service.operations.execute(
        'design_set_design_system_tokens',
        {
          systemId: 'system-helpra',
          expectedRevision: initial.data.contentRevision,
          patches: [{ kind: 'spacing', name: 'space-4', value: 18 }],
        },
        human,
      );
      expect(saved.ok).toBe(true);
      const lockDirStat = await lstat(path.join(stateDir, 'ds-locks'));
      expect(lockDirStat.isDirectory()).toBe(true);
      expect(lockDirStat.isSymbolicLink()).toBe(false);

      // Replacing stateDir/ds-locks with a symlink fails closed
      const outsideLockDir = path.join(dir, 'outside-locks');
      await mkdir(outsideLockDir, { recursive: true });
      await rm(path.join(stateDir, 'ds-locks'), { recursive: true, force: true });
      await symlink(outsideLockDir, path.join(stateDir, 'ds-locks'));

      if (!saved.ok) throw new Error('expected saved ok');
      const symlinkLockAttempt = await service.operations.execute(
        'design_set_design_system_tokens',
        {
          systemId: 'system-helpra',
          expectedRevision: saved.data.contentRevision,
          patches: [{ kind: 'spacing', name: 'space-4', value: 20 }],
        },
        human,
      );
      expect(symlinkLockAttempt.ok).toBe(false);
      if (!symlinkLockAttempt.ok) expect(symlinkLockAttempt.error.code).toBe('symlink_escape');
    } finally {
      await service.close();
    }
  });

  it('P1-3: updates camelCase foundation keys in place without token_css_collision and reads them on DTCG-only systems', async () => {
    const service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
    const human = { kind: 'human' as const, trustedLocal: true };
    try {
      await service.workspace.registerDesignSystem({ rootPath: dsRoot });
      const initial = await service.operations.execute(
        'design_browse_design_system',
        { systemId: 'system-helpra', browser: { kind: 'catalog' } },
        human,
      );
      if (!initial.ok) throw new Error('expected initial browse ok');

      const saved = await service.operations.execute(
        'design_set_design_system_tokens',
        {
          systemId: 'system-helpra',
          expectedRevision: initial.data.contentRevision,
          patches: [
            { kind: 'color', name: 'card-bg', theme: 'light', value: '#FAF8F5' },
            { kind: 'color', name: 'card-bg', theme: 'dark', value: '#3D3D3D' },
            { kind: 'color', name: 'card-in', theme: 'dark', value: '#4A4A4A' },
            { kind: 'color', name: 'panel-strong', theme: 'light', value: '#FFFFFF' },
            { kind: 'color', name: 'text-muted', theme: 'dark', value: '#C0BCB7' },
            { kind: 'radius', name: 'radius-card', value: 15 },
            { kind: 'fontSize', name: 'font-size-body-large', value: 16 },
          ],
        },
        human,
      );
      expect(saved.ok).toBe(true);

      const foundationDoc = JSON.parse(
        await readFile(path.join(dsRoot, 'tokens/foundation.tokens.json'), 'utf8'),
      ) as {
        foundation: {
          color: { light: Record<string, unknown>; dark: Record<string, unknown> };
          radius: Record<string, unknown>;
          fontSize: Record<string, unknown>;
        };
      };
      // Updated in place on camelCase keys — no duplicate kebab-case keys created
      expect(Object.hasOwn(foundationDoc.foundation.color.light, 'cardBg')).toBe(true);
      expect(Object.hasOwn(foundationDoc.foundation.color.light, 'card-bg')).toBe(false);
      expect(Object.hasOwn(foundationDoc.foundation.color.dark, 'textMuted')).toBe(true);
      expect(Object.hasOwn(foundationDoc.foundation.color.dark, 'text-muted')).toBe(false);
      expect(Object.hasOwn(foundationDoc.foundation.radius, 'card')).toBe(true);
      expect(Object.hasOwn(foundationDoc.foundation.radius, 'radius-card')).toBe(false);
      expect(Object.hasOwn(foundationDoc.foundation.fontSize, 'bodyLarge')).toBe(true);
      expect(Object.hasOwn(foundationDoc.foundation.fontSize, 'font-size-body-large')).toBe(false);

      // DTCG-only reader (no tokens.json, no tokens.css) reads the updated camelCase values
      const emptyCatalog: SystemBrowserCatalog = {
        kind: 'catalog',
        manifest: null,
        tokens: null,
        files: [],
        previews: [],
      };
      const dtcgOnly = resolveOpenDsTokenState(emptyCatalog, { foundation: foundationDoc });
      expect(dtcgOnly.colors['card-bg']).toEqual({ light: '#FAF8F5', dark: '#3D3D3D' });
      expect(dtcgOnly.colors['card-in']?.dark).toBe('#4A4A4A');
      expect(dtcgOnly.colors['panel-strong']?.light).toBe('#FFFFFF');
      expect(dtcgOnly.colors['text-muted']?.dark).toBe('#C0BCB7');
      expect(dtcgOnly.radii['radius-card']).toBe(15);
      expect(dtcgOnly.fontSizes['font-size-body-large']).toBe(16);
    } finally {
      await service.close();
    }
  });

  it('P2-2: fails closed on malformed/overlapping tokens.json, invalidates liveCache synchronously, and avoids SystemArtifacts quota exhaustion', async () => {
    const human = { kind: 'human' as const, trustedLocal: true };

    // 1. Malformed tokens.json and non-object JSON fail closed without partial writes
    const malformedService = await createService({ stateDir, controlPort: 0, previewPort: 0 });
    try {
      await malformedService.workspace.registerDesignSystem({ rootPath: dsRoot });
      const foundationBefore = await readFile(path.join(dsRoot, 'tokens/foundation.tokens.json'), 'utf8');
      const cssBefore = await readFile(path.join(dsRoot, 'tokens.css'), 'utf8');

      for (const badJson of ['{broken', '[]', 'null']) {
        await writeFile(path.join(dsRoot, 'tokens.json'), badJson);
        const badRev = membersDigest(await designSystemTreeMembers(dsRoot));
        const res = await malformedService.operations.execute(
          'design_set_design_system_tokens',
          {
            systemId: 'system-helpra',
            expectedRevision: badRev,
            patches: [{ kind: 'spacing', name: 'space-4', value: 30 }],
          },
          human,
        );
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.code).toBe('invalid_input');
        expect(await readFile(path.join(dsRoot, 'tokens/foundation.tokens.json'), 'utf8')).toBe(foundationBefore);
        expect(await readFile(path.join(dsRoot, 'tokens.css'), 'utf8')).toBe(cssBefore);
      }

      // Restore valid tokens.json, test overlapping extensions.canonical.tokens fails closed
      await writeFile(path.join(dsRoot, 'tokens.json'), '{"name":"Helpra"}\n');
      const sysPath = path.join(dsRoot, 'system.json');
      const sysOrig = await readFile(sysPath, 'utf8');
      const sysOverlap = JSON.parse(sysOrig) as Record<string, unknown>;
      sysOverlap.extensions = { canonical: { tokens: 'design-system/tokens/foundation.tokens.json' } };
      await writeFile(sysPath, `${JSON.stringify(sysOverlap, null, 2)}\n`);
      const overlapRev = membersDigest(await designSystemTreeMembers(dsRoot));
      const overlapRes = await malformedService.operations.execute(
        'design_set_design_system_tokens',
        {
          systemId: 'system-helpra',
          expectedRevision: overlapRev,
          patches: [{ kind: 'spacing', name: 'space-4', value: 30 }],
        },
        human,
      );
      expect(overlapRes.ok).toBe(false);
      if (!overlapRes.ok) expect(overlapRes.error.code).toBe('invalid_input');
      await writeFile(sysPath, sysOrig);

      // 2. Synchronous liveCache invalidation for connected project (even with watch: false)
      const linkedProject = path.join(dir, 'linked-project');
      await createDemoProject(linkedProject);
      const manifestPath = path.join(linkedProject, 'design.manifest.json');
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
      manifest.projectId = 'linked-live-cache';
      manifest.designSystemRef = { systemId: 'system-helpra' };
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      const opened = await malformedService.workspace.openProject({ rootPath: linkedProject });
      const ctxBefore = await malformedService.operations.execute(
        'design_get_context',
        { workingCopyId: opened.workingCopyId, detail: 'summary' },
        human,
      );
      if (!ctxBefore.ok) throw new Error('expected context before');

      // 3. 18 consecutive edit + browse(file) cycles never hit 429 SystemArtifacts 16-dir quota
      const currentRev = await malformedService.operations.execute(
        'design_browse_design_system',
        { systemId: 'system-helpra', browser: { kind: 'catalog' } },
        human,
      );
      if (!currentRev.ok) throw new Error('expected catalog');
      let rev = currentRev.data.contentRevision;

      for (let step = 1; step <= 18; step += 1) {
        const fileRes = await malformedService.operations.execute(
          'design_browse_design_system',
          { systemId: 'system-helpra', browser: { kind: 'file', path: 'design-system/tokens.css' } },
          human,
        );
        expect(fileRes.ok).toBe(true);

        const editRes = await malformedService.operations.execute(
          'design_set_design_system_tokens',
          {
            systemId: 'system-helpra',
            expectedRevision: rev,
            patches: [{ kind: 'spacing', name: 'space-4', value: 16 + step }],
          },
          human,
        );
        expect(editRes.ok).toBe(true);
        if (!editRes.ok) throw new Error(`edit failed at step ${step}`);
        rev = editRes.data.contentRevision;
      }

      const ctxAfter = await malformedService.operations.execute(
        'design_get_context',
        { workingCopyId: opened.workingCopyId, detail: 'summary' },
        human,
      );
      if (!ctxAfter.ok) throw new Error('expected context after');
      expect(ctxAfter.data.contentRevision).not.toBe(ctxBefore.data.contentRevision);
    } finally {
      await malformedService.close();
    }
  });
});
