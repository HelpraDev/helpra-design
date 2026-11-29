import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.js';

interface SeededBoard {
  id: string;
  name: string;
  pageId: string;
  pageName: string;
  status: 'pending_approval' | 'in_progress';
}

async function seedMultiPageCanvas(projectRoot: string): Promise<{ canvasId: string; boards: SeededBoard[] }> {
  const canvasId = 'canvas-workspace-overview';
  const pageCount = 5;
  const boardsPerPage = 3;
  const pagePaths: string[] = [];
  const boards: SeededBoard[] = [];
  const baseMs = Date.parse('2026-11-26T12:00:00.000Z');
  let orderIndex = 0;

  for (let p = 1; p <= pageCount; p += 1) {
    const pageId = `page-mvp3-${p}`;
    const pageName = `${String(p).padStart(2, '0')} · Раздел ${p}`;
    const pageRel = `canvases/${canvasId}/pages/${pageId}/page.json`;
    pagePaths.push(pageRel);
    const artboardPaths: string[] = [];

    for (let b = 1; b <= boardsPerPage; b += 1) {
      const id = `artboard-mvp3-p${p}-b${b}`;
      const name = `M${p}0${b} · Экран ${p}.${b}`;
      const boardRel = `canvases/${canvasId}/pages/${pageId}/artboards/${id}/artboard.json`;
      const htmlRel = `src/${id}.html`;
      artboardPaths.push(boardRel);
      const isInProgress = p === pageCount && b === boardsPerPage;
      const status = isInProgress ? 'in_progress' : 'pending_approval';
      // Decreasing timestamps so queue order is deterministic: p1-b1, p1-b2, p1-b3, p2-b1, ...
      const updatedAt = new Date(baseMs - orderIndex * 60_000).toISOString();
      orderIndex += 1;

      await mkdir(join(projectRoot, `canvases/${canvasId}/pages/${pageId}/artboards/${id}`), { recursive: true });
      await mkdir(join(projectRoot, 'src'), { recursive: true });
      await writeFile(
        join(projectRoot, htmlRel),
        `<!doctype html><html lang="ru"><body><main style="padding:32px;font-family:sans-serif"><h1>${name}</h1></main></body></html>`,
      );
      await writeFile(
        join(projectRoot, boardRel),
        JSON.stringify({
          schemaVersion: 1,
          id,
          pageId,
          name,
          order: b - 1,
          position: { x: (b - 1) * 1400, y: 0 },
          viewport: { width: 1120, height: 760 },
          theme: 'dark',
          entrypoint: { kind: 'html', path: htmlRel },
          scenario: { id: 'default' },
          approval: {
            status,
            updatedAt,
            updatedBy: 'agent',
          },
        }, null, 2),
      );
      boards.push({ id, name, pageId, pageName, status });
    }

    await writeFile(
      join(projectRoot, pageRel),
      JSON.stringify({
        schemaVersion: 1,
        id: pageId,
        canvasId,
        name: pageName,
        order: p - 1,
        artboardPaths,
      }, null, 2),
    );
  }

  await writeFile(
    join(projectRoot, `canvases/${canvasId}/canvas.json`),
    JSON.stringify({
      schemaVersion: 1,
      id: canvasId,
      name: 'Example workspace',
      order: 10,
      pagePaths,
    }, null, 2),
  );

  // Register the new canvas in design.manifest.json
  const manifestPath = join(projectRoot, 'design.manifest.json');
  const { readFile } = await import('node:fs/promises');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { canvases: string[] };
  manifest.canvases.push(`canvases/${canvasId}/canvas.json`);
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));

  return { canvasId, boards };
}

async function waitCenteredClearOfDrawer(page: Page) {
  await expect.poll(async () => page.evaluate(() => {
    const workspace = document.querySelector('.workspace');
    const artboard = document.querySelector('article.artboard.active .artboard-paper');
    const drawer = document.querySelector('.approvals-panel');
    if (!workspace || !artboard || !drawer) return null;
    const ws = workspace.getBoundingClientRect();
    const ab = artboard.getBoundingClientRect();
    const dr = drawer.getBoundingClientRect();
    const visibleLeft = ws.left + 40;
    const visibleRight = dr.left - 12;
    const visibleCenterX = (visibleLeft + visibleRight) / 2;
    const abCenterX = (ab.left + ab.right) / 2;
    return {
      centered: Math.abs(abCenterX - visibleCenterX) < 10,
      clearsDrawer: ab.right <= dr.left + 2,
    };
  }), { timeout: 10_000 }).toEqual({ centered: true, clearsDrawer: true });
}

test('multi-page approve in right panel auto-advances across pages, flies camera, scrolls list, and survives rapid clicks + in-flight refresh without showing "– / N"', async ({
  design,
  page,
}) => {
  const { canvasId, boards } = await seedMultiPageCanvas(design.projectRoot);
  await design.restart();

  const pendingBoards = boards.filter((b) => b.status === 'pending_approval');
  const totalPending = pendingBoards.length; // 14 pending boards across 5 pages
  const first = pendingBoards[0]!;
  const second = pendingBoards[1]!;
  const third = pendingBoards[2]!;
  const fourth = pendingBoards[3]!; // on page 2!
  const fifth = pendingBoards[4]!;
  const lastPending = pendingBoards[totalPending - 1]!;
  const inProgressBoard = boards.find((b) => b.status === 'in_progress')!;

  expect(first.pageId).not.toBe(fourth.pageId);

  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${first.id}`);
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', first.id);
  await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', canvasId);

  // Open the right approvals panel
  await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Ревью макетов' });
  await expect(panel).toBeVisible();
  const queuePos = page.getByTestId('approvals-queue-position');
  await expect(queuePos).toHaveText(`1 / ${totalPending}`);

  // Record every queue-position text change so we prove "– / N" NEVER appears during approve flows
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="approvals-queue-position"]');
    const seen: string[] = [];
    (window as unknown as { __seenQueuePositions: string[] }).__seenQueuePositions = seen;
    if (!el) return;
    seen.push((el.textContent ?? '').trim());
    const observer = new MutationObserver(() => {
      seen.push((el.textContent ?? '').trim());
    });
    observer.observe(el, { childList: true, characterData: true, subtree: true });
  });

  // Pan the camera away before approving so camera flight movement is measurable
  const surface = page.locator('.workspace');
  const box = await surface.boundingBox();
  if (!box) throw new Error('Missing workspace box');
  await page.mouse.move(box.x + 200, box.y + 200);
  await page.mouse.wheel(320, 180);
  const cameraBeforeApprove = await page.locator('.canvas-space').getAttribute('style');

  const approveBtn = panel.getByRole('button', { name: 'Одобрить', exact: true });

  // 1) 3 rapid consecutive clicks: 1st -> 2nd -> 3rd -> 4th (crosses from page 1 to page 2!)
  await approveBtn.click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', second.id);
  await expect(queuePos).toHaveText(`1 / ${totalPending - 1}`);

  await approveBtn.click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', third.id);
  await expect(queuePos).toHaveText(`1 / ${totalPending - 2}`);

  await approveBtn.click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', fourth.id);
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-page-id', fourth.pageId);
  await expect(queuePos).toHaveText(`1 / ${totalPending - 3}`);
  await expect(panel.locator(`[data-approval-item="${fourth.id}"]`)).toHaveAttribute('aria-current', 'true');
  await expect(page.getByRole('button', { name: 'Холст и страница' })).toContainText(fourth.pageName);

  // Camera must have genuinely moved and centered the 4th artboard clear of the drawer
  await waitCenteredClearOfDrawer(page);
  const cameraAfterApprove = await page.locator('.canvas-space').getAttribute('style');
  expect(cameraAfterApprove).not.toBe(cameraBeforeApprove);

  // Assert "– / N" NEVER appeared during the 3 rapid approvals
  const seenAfterRapid = await page.evaluate(
    () => (window as unknown as { __seenQueuePositions: string[] }).__seenQueuePositions.slice(),
  );
  expect(seenAfterRapid.some((text) => text.startsWith('–'))).toBe(false);

  // 2) Scrollability + wrap-around from the last pending board to the first remaining pending board
  await page.setViewportSize({ width: 1280, height: 520 });
  const scrollContainer = panel.locator('.approvals-scroll');
  await expect.poll(() => scrollContainer.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await panel.locator(`[data-approval-item="${lastPending.id}"]`).click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', lastPending.id);
  await expect(queuePos).toHaveText(`${totalPending - 3} / ${totalPending - 3}`);

  // Approve last pending item -> wraps to the first remaining pending item (fourth) and scrolls it into view
  await approveBtn.click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', fourth.id);
  await expect(queuePos).toHaveText(`1 / ${totalPending - 4}`);
  await expect.poll(async () => panel.locator(`[data-approval-item="${fourth.id}"]`).evaluate((row) => {
    const container = row.closest('.approvals-scroll');
    if (!container) return false;
    const rowRect = row.getBoundingClientRect();
    const boxRect = container.getBoundingClientRect();
    return rowRect.top >= boxRect.top - 2 && rowRect.bottom <= boxRect.bottom + 2;
  })).toBe(true);

  // 3) Approving while an in-flight design_get_context refresh finishes must NOT revert selectedId to the approved board
  let releaseContext: (() => void) | undefined;
  let holdContext = true;
  await page.route('**/api/operations/design_get_context', async (route) => {
    if (holdContext) {
      holdContext = false;
      const response = await route.fetch();
      await new Promise<void>((resolve) => { releaseContext = resolve; });
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  });

  // Wait for the periodic background poll to start an in-flight design_get_context refresh, then click "Одобрить" on fourth -> advances to fifth
  await expect.poll(() => Boolean(releaseContext), { timeout: 15_000 }).toBe(true);
  await approveBtn.click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', fifth.id);
  await expect(queuePos).toHaveText(`1 / ${totalPending - 5}`);
  // Wait for approval POST to commit, then release the stale pre-approval topology response
  await page.waitForTimeout(200);
  releaseContext?.();
  await page.waitForTimeout(250);
  await page.unroute('**/api/operations/design_get_context');

  // Selection and queue counter must stay firmly on fifth (never revert to fourth / "– / N")
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', fifth.id);
  await expect(queuePos).toHaveText(`1 / ${totalPending - 5}`);

  // 4) Approving an in_progress board while pending items exist jumps cleanly to 1 / N (and expands pending section if collapsed)
  await panel.locator(`[data-approval-item="${inProgressBoard.id}"]`).click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', inProgressBoard.id);
  const pendingToggle = panel.locator('[data-approval-section="pending_approval"] .approvals-section-toggle');
  await pendingToggle.click();
  await expect(pendingToggle).toHaveAttribute('aria-expanded', 'false');
  await approveBtn.click();
  await expect(pendingToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', fifth.id);
  await expect(queuePos).toHaveText(`1 / ${totalPending - 5}`);

  // 5) Reload confirms all 6 approvals persisted cleanly on disk
  await page.reload();
  await expect(page.locator('article.artboard.active')).toBeVisible();
  await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
  const reloadedPanel = page.getByRole('complementary', { name: 'Ревью макетов' });
  await expect(
    reloadedPanel.locator('[data-approval-section="pending_approval"] .approvals-section-toggle'),
  ).toContainText(`Ожидают одобрения · ${totalPending - 5}`);
  await expect(
    reloadedPanel.locator('[data-approval-section="approved"] .approvals-section-toggle'),
  ).toContainText('Одобрено · 6');
});
