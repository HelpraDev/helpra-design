import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { startLoopbackCallback } from '../../src/service/external/client/loopback-callback.js';
import { renderCallbackPage } from '../../src/service/external/client/loopback-page.js';

const issuer = 'https://design.example.test';
const state = 'test-state-which-must-not-appear-in-the-page';
const code = 'test-code-which-must-not-appear-in-the-page';

function redirect(uri: string, params: Record<string, string> = { code }): string {
  return uri + '?' + new URLSearchParams({ iss: issuer, state, ...params });
}

describe('CLI OAuth callback page', () => {
  it('escapes dynamic HTML text and serves a page with hashed inline assets', async () => {
    const markup = '<b data-value="sample">A&B</b>';
    expect(renderCallbackPage('success', 'en', markup)).toContain('&lt;b data-value=&quot;sample&quot;&gt;A&amp;B&lt;/b&gt;');
    const redeem = vi.fn(async () => {});
    const callback = await startLoopbackCallback(issuer, state, new AbortController().signal, redeem);
    try {
      const response = await fetch(redirect(callback.redirectUri), { headers: { 'Accept-Language': 'en;q=0.5, ru-RU;q=0.9' } });
      const html = await response.text();
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
      const csp = response.headers.get('Content-Security-Policy');
      expect(csp).toContain("default-src 'none'");
      expect(csp).not.toContain("'unsafe-inline'");
      for (const tag of ['style', 'script']) {
        const inline = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'u').exec(html)?.[1];
        if (!inline) throw new Error(`No inline ${tag}`);
        expect(csp).toContain(`${tag}-src 'sha256-${createHash('sha256').update(inline).digest('base64')}'`);
      }
      expect(html).toContain('<html lang="ru">');
      expect(html).toContain('Вы вошли в Helpra Design');
      expect(html).toContain(new URL(issuer).host);
      expect(html).not.toContain(code);
      expect(html).not.toContain(state);
      expect(redeem).toHaveBeenCalledExactlyOnceWith(code, callback.redirectUri);
      expect(await callback.result).toEqual({ kind: 'success' });
    } finally { await callback.close(); }
  });

  it('ignores untrusted query and error details and reports a failed exchange', async () => {
    const markup = '<b data-value="untrusted">do not reflect</b>';
    const secret = 'hdr_fixture_refresh_token';
    const error = new Error(`${markup} ${secret}`);
    const redeem = vi.fn(async () => { throw error; });
    const callback = await startLoopbackCallback(issuer, state, new AbortController().signal, redeem);
    try {
      const invalid = await fetch(redirect(callback.redirectUri, { error: markup }));
      const invalidHtml = await invalid.text();
      expect(invalid.status).toBe(400);
      expect(invalidHtml).toContain('This sign-in request is invalid');
      expect(invalidHtml).not.toContain('do not reflect');
      expect(redeem).not.toHaveBeenCalled();
      const failed = await fetch(redirect(callback.redirectUri), { headers: { 'Accept-Language': 'ru;q=0, en-GB;q=0.5' } });
      const failureHtml = await failed.text();
      expect(failed.status).toBe(500);
      expect(failureHtml).toContain('Couldn’t complete sign-in');
      for (const value of [secret, code, state, 'do not reflect']) expect(failureHtml).not.toContain(value);
      expect(await callback.result).toEqual({ kind: 'error', error });
    } finally { await callback.close(); }
  });

  it('shows cancellation without redeeming a code', async () => {
    const redeem = vi.fn(async () => {});
    const callback = await startLoopbackCallback(issuer, state, new AbortController().signal, redeem);
    try {
      const response = await fetch(redirect(callback.redirectUri, { error: 'access_denied' }));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('Sign-in was cancelled');
      expect(redeem).not.toHaveBeenCalled();
      expect(await callback.result).toEqual({ kind: 'cancelled' });
    } finally { await callback.close(); }
  });
});
