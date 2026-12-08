import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, expect, it } from 'vitest';

const probe = `
  import { createElement, StrictMode, useEffect, useState } from "react";
  import { createRoot } from "react-dom/client";
  import { z } from "zod";
  import { useEditorRoute } from "/src/ui/external/navigation.ts";
  import { publicLinkRouteKey } from "/src/ui/external/public-link-entry.ts";
  import { usePublicLink } from "/src/ui/external/public-link.ts";
  const schema = z.literal("ready");
  function Link({ route }) {
    const invalid = route.pathname === "/invite" ? "invalid_invitation" : "invalid_email_link";
    const result = usePublicLink(route, "/probe-inspect", schema, invalid);
    useEffect(() => {
      document.body.dataset.effects = Number(document.body.dataset.effects || 0) + 1;
    }, []);
    return createElement("output", {}, result.data || result.failure?.error.code || "loading");
  }
  function App() {
    const route = useEditorRoute();
    const [generation, setGeneration] = useState(0);
    return [
      createElement("button", { key: "remount", onClick: () => setGeneration(value => value + 1) }, "Remount"),
      createElement(Link, { key: publicLinkRouteKey(route) + generation, route }),
    ];
  }
  window.addEventListener("pageshow", event => {
    if (event.persisted) document.body.dataset.restored = "true";
  });
  createRoot(document.getElementById("root")).render(createElement(StrictMode, {}, createElement(App)));
`;

let directory: string;
let server: ViteDevServer;
let browser: Browser;
let origin: string;

beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-public-link-'));
  const challenge = { user: null, csrfToken: randomBytes(32).toString('base64url') };
  server = await createServer({
    configFile: false, cacheDir: directory, server: { host: '127.0.0.1', port: 0, hmr: false },
    plugins: [{
      name: 'public-link-probe',
      resolveId: source => source === '/public-link-probe.js' ? '\0public-link-probe' : undefined,
      load: id => id === '\0public-link-probe' ? probe : undefined,
      configureServer({ middlewares }) {
        middlewares.use((request, response, next) => {
          switch (request.url) {
            case '/invite':
            case '/verify-email':
              response.writeHead(200, { 'Content-Type': 'text/html' });
              response.end('<!doctype html><div id="root"></div><script type="module" src="/public-link-probe.js"></script>');
              return;
            case '/other':
              response.writeHead(200, { 'Content-Type': 'text/html' });
              response.end('<!doctype html><h1>Another document</h1>');
              return;
            case '/api/auth/session':
            case '/probe-inspect':
              response.writeHead(200, { 'Content-Type': 'application/json' });
              response.end(JSON.stringify(request.url === '/probe-inspect' ? { ok: true, data: 'ready' } : challenge));
              return;
            default: next();
          }
        });
      },
    }],
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === 'string') throw new Error('Public link probe has no browser URL.');
  origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ channel: 'chromium', ignoreDefaultArgs: ['--disable-back-forward-cache'] });
});

it.each(['/invite', '/verify-email'])('re-reads the %s marker on remount and discards it if the live URL changes', async pathname => {
  const page = await browser.newPage();
  const token = randomBytes(32).toString('base64url');
  try {
    await page.goto(origin + pathname + '#' + token);
    const output = page.locator('output');
    await browserExpect(output).toHaveText('ready');
    await page.getByRole('button', { name: 'Remount' }).click();
    await browserExpect(page.locator('body')).toHaveAttribute('data-effects', '4');
    await browserExpect(output).toHaveText('ready');
    await page.evaluate(() => history.replaceState(history.state, '', location.pathname + '?other-entry'));
    await page.getByRole('button', { name: 'Remount' }).click();
    await browserExpect(output).toHaveText(pathname === '/invite' ? 'invalid_invitation' : 'invalid_email_link');
  } finally { await page.close(); }
});

it.each(['/invite', '/verify-email'])('keeps %s usable in memory when History API denies the fragment rewrite', async pathname => {
  const page = await browser.newPage();
  const token = randomBytes(32).toString('base64url');
  const url = origin + pathname + '#' + token;
  try {
    await page.addInitScript(() => {
      history.replaceState = () => { throw new DOMException('History rewrite denied', 'SecurityError'); };
    });
    await page.goto(url);
    await browserExpect(page.locator('output')).toHaveText('ready');
    await browserExpect(page.locator('body')).toHaveAttribute('data-effects', '2');
    await browserExpect(page).toHaveURL(url);
    expect(await page.evaluate(key => sessionStorage.getItem(key), 'helpra-design:public-link:' + pathname)).toBeNull();
    await page.getByRole('button', { name: 'Remount' }).click();
    await browserExpect(page.locator('body')).toHaveAttribute('data-effects', '4');
    await browserExpect(page.locator('output')).toHaveText('ready');
  } finally { await page.close(); }
});

afterAll(async () => {
  try { await browser?.close(); }
  finally {
    await server?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

it.each(['/invite', '/verify-email'])('restores only the current %s history entry under StrictMode and BFCache', async pathname => {
  const page = await browser.newPage();
  const first = randomBytes(32).toString('base64url');
  const second = randomBytes(32).toString('base64url');
  const url = origin + pathname;
  const marker = () => page.evaluate(() => history.state);
  try {
    await page.goto(url + '#' + first);
    await browserExpect(page.locator('output')).toHaveText('ready');
    await browserExpect(page.locator('body')).toHaveAttribute('data-effects', '2');
    await browserExpect(page).toHaveURL(url);
    const entry = await marker();
    expect(entry).toHaveProperty('helpraDesignPublicLink', expect.any(String));
    expect(JSON.stringify(entry)).not.toContain(first);
    await page.reload();
    await browserExpect(page.locator('output')).toHaveText('ready');
    await browserExpect(page.locator('body')).toHaveAttribute('data-effects', '2');
    expect(await marker()).toEqual(entry);

    await page.goto(origin + '/other');
    await page.goBack({ waitUntil: 'commit' });
    await browserExpect(page.locator('body')).toHaveAttribute('data-restored', 'true');
    await browserExpect(page.locator('output')).toHaveText('ready');
    expect(await marker()).toEqual(entry);
    await page.goto(origin + '/other');
    await page.goto(url);
    await browserExpect(page.locator('output')).toHaveText(pathname === '/invite' ? 'invalid_invitation' : 'invalid_email_link');
    expect(await marker()).toBeNull();

    await page.goto(url + '#' + second, { waitUntil: 'commit' });
    await browserExpect(page.locator('output')).toHaveText('ready');
    expect(await marker()).not.toEqual(entry);
    const saved = await page.evaluate(key => sessionStorage.getItem(key), 'helpra-design:public-link:' + pathname);
    expect(saved).toContain(second);
    expect(saved).not.toContain(first);
  } finally { await page.close(); }
});
