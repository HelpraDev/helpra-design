import { mkdir, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { test, expect } from './fixture.js';
import { exportSchema } from './schemas.js';
import { zipEntries } from './artifact-checks.js';
import { saveEvidence } from './evidence.js';
import { serveExport } from './static-export.js';
import { connectMcp } from './mcp-client.js';

test('HTML and React exports remain interactive with editor stopped and all external network blocked', async ({ design, page }, testInfo) => {
  const exported = await design.client.operation('design_export', { workingCopyId: design.workingCopyId, format: 'html', scope: { kind: 'artboards', ids: ['artboard-landing-desktop', 'artboard-app-desktop'] } }, exportSchema);
  const download = exported.files[0];
  if (!download) throw new Error('HTML export omitted file');
  const bytes = await design.client.resource(download.resource.url);
  const entries = zipEntries(bytes);
  await saveEvidence(testInfo, 'offline-prototype.zip', bytes, exported);
  const root = join(design.root, 'offline-prototype');
  for (const [name, content] of Object.entries(entries)) {
    if (name.endsWith('/')) continue;
    if (/\.(html|css|js|json|txt)$/.test(name)) {
      const text = new TextDecoder().decode(content);
      for (const forbidden of [design.token, design.agentToken, design.controlOrigin, design.previewOrigin]) expect(text.includes(forbidden), `export excludes control data from ${name}`).toBe(false);
    }
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  expect(entries['README.txt']).toBeDefined();
  await rm(join(design.projectRoot, '.system/cache'), { recursive: true, force: true });
  await design.stop();
  const staticServer = await serveExport(root);
  try {
    const attemptedExternal: string[] = [];
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === staticServer.origin || ['data:', 'blob:'].includes(url.protocol)) await route.continue();
      else { attemptedExternal.push(url.origin); await route.abort(); }
    });
    const verifyLocalInter = async () => {
      await expect.poll(() => page.evaluate(() => [...document.fonts].some((item) => /Inter/i.test(item.family))), { message: 'Prototype stylesheet registers its bundled Inter faces' }).toBe(true);
      const fonts = await page.evaluate(async () => {
        await document.fonts.ready;
        const faces = [...document.fonts];
        const latinFace = faces.find((item) => /Inter/i.test(item.family) && !/Cyrillic/i.test(item.family));
        const cyrillicFace = faces.find((item) => /Inter.*Cyrillic/i.test(item.family));
        if (!latinFace || !cyrillicFace) throw new Error('Portable prototype did not register bundled Inter faces');
        const latinFamily = latinFace.family.replace(/^["']|["']$/g, '');
        const cyrillicFamily = cyrillicFace.family.replace(/^["']|["']$/g, '');
        const latin = await document.fonts.load(`16px ${JSON.stringify(latinFamily)}`, 'Helpra');
        const cyrillic = await document.fonts.load(`16px ${JSON.stringify(cyrillicFamily)}`, 'Проверка');
        return { latinFamily, cyrillicFamily, bodyFamily: getComputedStyle(document.body).fontFamily, latin: latin.map((item) => item.status), cyrillic: cyrillic.map((item) => item.status) };
      });
      expect(fonts.bodyFamily).toContain(fonts.latinFamily);
      expect(fonts.bodyFamily).toContain(fonts.cyrillicFamily);
      expect(fonts.latin.length).toBeGreaterThan(0);
      expect(fonts.cyrillic.length).toBeGreaterThan(0);
      expect([...fonts.latin, ...fonts.cyrillic].every((status) => status === 'loaded')).toBe(true);
      return fonts;
    };
    await page.goto(staticServer.origin);
    await page.getByRole('link', { name: 'landing desktop', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Start your workspace', exact: true })).toBeVisible();
    const landingFonts = await verifyLocalInter();
    await page.getByRole('button', { name: 'Start your workspace', exact: true }).click();
    await expect(page.locator('#notice')).toHaveText('Your workspace is ready to begin.');
    await page.goto(staticServer.origin);
    await page.getByRole('link', { name: 'app desktop', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Create project', exact: true })).toBeVisible();
    const reactFonts = await verifyLocalInter();
    await page.getByRole('button', { name: 'Create project', exact: true }).click();
    await expect(page.locator('[data-design-id="notice"]')).toHaveText('Project created');
    expect(attemptedExternal).toEqual([]);
    await saveEvidence(testInfo, 'offline-react.png', await page.screenshot(), { contentRevision: exported.contentRevision, mapping: exported.mapping, editorStopped: true, externalRequests: attemptedExternal, fonts: { landing: landingFonts, react: reactFonts } });
  } finally { await staticServer.close(); }
});

test('MCP bridge reports the local endpoint unavailable after the owned service stops', async ({ design }) => {
  const mcp = await connectMcp(design);
  try {
    expect((await mcp.listTools()).tools.some((tool) => tool.name === 'design_get_context')).toBe(true);
    await design.stop();
    const result = z.object({ isError: z.literal(true), content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()) }).parse(await mcp.callTool({ name: 'design_get_context', arguments: { workingCopyId: design.workingCopyId } }));
    const text = result.content.find((item) => item.type === 'text')?.text;
    if (!text) throw new Error('MCP unavailability omitted structured explanation');
    const failure = z.object({ ok: z.literal(false), error: z.object({ code: z.literal('service_unavailable'), message: z.string() }) }).parse(JSON.parse(text));
    expect(failure.error.message).toMatch(/local|reach|unavailable/i);
  } finally { await mcp.close(); }
});
