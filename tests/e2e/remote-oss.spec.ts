import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { createService } from '../../src/service/index.js';

async function unusedPort() {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  if (!address || typeof address === 'string') throw new Error('Loopback port is unavailable');
  return address.port;
}

test('remote browser signs in with a protected cookie, issues an agent key and signs out', async ({ page, context }) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'design-remote-browser-'));
  const token = randomBytes(32).toString('base64url');
  const controlPort = await unusedPort();
  const controlOrigin = `http://127.0.0.1:${controlPort}`;
  const previewOrigin = 'http://localhost:4311';
  let service: Awaited<ReturnType<typeof createService>> | undefined;
  try {
    service = await createService({
      stateDir: directory, token, agentToken: randomBytes(32).toString('base64url'), controlPort,
      remote: { controlOrigin, previewOrigin, bindHost: '127.0.0.1', allowPrivateHttp: true },
    });
    await page.goto(controlOrigin);
    await page.getByLabel('Ключ доступа', { exact: true }).fill(token);
    await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
    const signOut = page.getByRole('button', { name: 'Выйти', exact: true });
    await expect(signOut).toBeVisible();
    const session = (await context.cookies(controlOrigin)).find(cookie => cookie.name === '__Host-hd_session');
    expect(session).toMatchObject({ httpOnly: true, sameSite: 'Strict', secure: true, path: '/' });
    expect((await context.cookies(previewOrigin)).find(cookie => cookie.name === '__Host-hd_session')).toBeUndefined();
    await page.reload();
    await expect(signOut).toBeVisible();
    await page.getByRole('button', { name: 'MCP settings' }).click();
    await page.getByRole('button', { name: 'Выпустить ключ', exact: true }).click();
    await expect(page.locator('[data-private] code')).toHaveText(/^hd_agt_[A-Za-z0-9_-]{43}$/);
    await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await signOut.click();
    await expect(page.getByLabel('Ключ доступа', { exact: true })).toBeVisible();
    expect((await context.cookies(controlOrigin)).filter(cookie => cookie.name === '__Host-hd_session')).toEqual([]);
    expect((await page.request.get(controlOrigin + '/api/identity')).status()).toBe(401);
  } finally { await service?.close(); await rm(directory, { recursive: true, force: true }); }
});
