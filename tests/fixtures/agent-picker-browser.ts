import type { Page } from '@playwright/test';
import { build } from 'vite';

export async function buildAgentPickerFixture() {
  const result = await build({
    configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' },
    build: { write: false, lib: { entry: 'tests/fixtures/agent-picker-scroll.tsx', name: 'AgentPickerFixture', formats: ['iife'] } },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  if (!bundle || !('output' in bundle)) throw new Error('Missing picker fixture bundle');
  const entry = bundle.output.find(file => file.type === 'chunk');
  const css = bundle.output.find(file => file.type === 'asset' && file.fileName.endsWith('.css'));
  if (!entry || css?.type !== 'asset' || typeof css.source !== 'string') throw new Error('Incomplete picker fixture bundle');
  return { script: entry.code, style: css.source };
}

export async function loadAgentPickerFixture(page: Page, { script, style }: Awaited<ReturnType<typeof buildAgentPickerFixture>>, scenario = '') {
  await page.setContent(`<!doctype html><html data-theme="dark"><body data-scenario="${scenario}"></body></html>`);
  await page.addStyleTag({ content: style });
  const error = page.waitForEvent('pageerror');
  await page.addScriptTag({ content: script });
  const startup = await Promise.race([error, page.getByTestId('ide-status-indicator').waitFor()]);
  if (startup) throw startup;
}
