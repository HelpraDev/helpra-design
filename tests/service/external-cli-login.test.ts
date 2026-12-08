import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectedDeviceSchema, oauthPaths } from '../../src/contracts/external-credentials.js';
import { startLoopbackCallback } from '../../src/service/external/client/loopback-callback.js';
import { externalCliEnv, spawnCredentialCli } from '../fixtures/external-cli.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { cli, request, stopCli } from '../fixtures/external-network.js';
import { bearer, decideConsent, issuePat, prepareConsent, readPayload } from '../fixtures/external-oauth.js';

describe('external personal CLI and stdio', () => {
  let fixture: ExternalEditorFixture;
  beforeAll(async () => { fixture = await externalEditorFixture({ tls: true }); });
  afterAll(async () => { await fixture?.close(); });

  it('binds the loopback callback to its path, issuer, state and literal host', async () => {
    const issuer = fixture.controlOrigin;
    const state = randomBytes(32).toString('base64url');
    const code = randomBytes(32).toString('base64url');
    let redeemed: string | undefined;
    const callback = await startLoopbackCallback(issuer, state, new AbortController().signal, async received => { redeemed = received; });
    try {
      const redirect = new URL(callback.redirectUri);
      const params = { iss: issuer, state, code };
      for (const invalid of [
        '/wrong?' + new URLSearchParams(params), redirect.pathname + '?' + new URLSearchParams({ ...params, state: 'different' }),
        redirect.pathname + '?' + new URLSearchParams({ ...params, iss: 'https://other.example' }),
        redirect.pathname + '?' + new URLSearchParams(params) + '&state=duplicate',
      ]) expect((await fetch(redirect.origin + invalid)).status).toBe(400);
      expect((await request(Number(redirect.port), { path: redirect.pathname + '?' + new URLSearchParams(params),
        headers: { Host: 'unrelated.example' } })).status).toBe(400);
      expect(redeemed).toBeUndefined();
      expect((await fetch(redirect.href + '?' + new URLSearchParams(params))).status).toBe(200);
      expect(await callback.result).toEqual({ kind: 'success' });
      expect(redeemed).toBe(code);
    } finally { await callback.close(); }
  });

  it.skipIf(process.platform !== 'linux')('opens the system browser with PKCE and signs in through a real loopback child process', async () => {
    const local = path.join(fixture.directory, 'browser-login');
    await mkdir(local);
    const file = path.join(local, 'authorize');
    await writeFile(path.join(local, 'xdg-open'), '#!/bin/sh\nprintf "%s\\n" "$1" > "$HELPRA_TEST_BROWSER_CAPTURE"\n', { mode: 0o700 });
    const env = { ...externalCliEnv(fixture, path.join(local, 'credentials')), PATH: local + path.delimiter + process.env.PATH,
      DISPLAY: ':fixture', SSH_CLIENT: '', SSH_CONNECTION: '', SSH_TTY: '', HELPRA_TEST_BROWSER_CAPTURE: file };
    const login = spawnCredentialCli(['login', fixture.controlOrigin, '--device-name', 'PKCE workstation'], env);
    try {
      await expect.poll(() => readFile(file, 'utf8').catch(() => ''), { timeout: 10_000 }).toContain('/oauth/authorize?');
      const authorize = new URL((await readFile(file, 'utf8')).trim());
      expect(authorize.origin).toBe(fixture.controlOrigin);
      expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authorize.searchParams.has('code_verifier')).toBe(false);
      const session = await fixture.session('designer');
      const context = await prepareConsent(fixture, session, { kind: 'browser', query: authorize.search });
      const accepted = await decideConsent(fixture, session, context);
      const redirect = new URL(accepted.redirectTo ?? '');
      expect(redirect.searchParams.get('state')).toBe(authorize.searchParams.get('state'));
      const response = await fetch(redirect);
      expect(response.status).toBe(200);
      const resultPage = await response.text();
      expect(resultPage).toContain('You’re signed in to Helpra Design');
      expect(resultPage).not.toContain(redirect.searchParams.get('code'));
      expect(await readdir(path.join(local, 'credentials'))).toContainEqual(expect.stringMatching(/\.json$/u));
      const result = await login.exited;
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ ok: true, data: { origin: fixture.controlOrigin } });
      expect(result.stderr).not.toContain(redirect.searchParams.get('code'));
      await expect(fetch(redirect)).rejects.toThrow();
    } finally { await stopCli(login.child); }
  });

  it('uses Device Code on SSH, shares the refresh lock with whoami and proxies real child stdio for the same account', async () => {
    const directory = path.join(fixture.directory, 'headless-credentials');
    const env = { ...externalCliEnv(fixture, directory), SSH_CONNECTION: 'fixture' };
    const login = spawnCredentialCli(['login', fixture.controlOrigin, '--device-name', 'SSH test'], env);
    try {
      await expect.poll(login.stderr, { timeout: 8000 }).toMatch(/enter [A-Z2-9]{4}-[A-Z2-9]{4}\./u);
      const userCode = /enter ([A-Z2-9]{4}-[A-Z2-9]{4})\./u.exec(login.stderr())?.[1];
      if (!userCode) throw new Error('CLI did not display a user code');
      expect(login.stderr()).toContain(fixture.controlOrigin + '/device');
      const browser = await fixture.session('client');
      const consent = await prepareConsent(fixture, browser, { kind: 'device', userCode });
      await decideConsent(fixture, browser, consent);
      expect((await login.exited).code).toBe(0);

      const identities = await Promise.all([0, 1].map(() => spawnCredentialCli(['whoami', fixture.controlOrigin], env).exited));
      for (const result of identities) {
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, data: { id: fixture.memberIds.client, email: 'client@example.test' } });
        expect(result.stdout).not.toMatch(/hd[apr]_/u);
      }
      const file = (await readdir(directory)).find(name => name.endsWith('.json'));
      if (!file) throw new Error('Credential file was not written');
      const info = await stat(path.join(directory, file));
      if (process.platform !== 'win32') {
        expect(info.mode & 0o777).toBe(0o600);
        expect((await stat(directory)).mode & 0o777).toBe(0o700);
      }
      const transport = new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--origin', fixture.controlOrigin], env,
        stderr: 'pipe' });
      let diagnostic = '';
      transport.stderr?.on('data', chunk => { diagnostic += String(chunk); });
      const client = new Client({ name: 'personal-cli-fixture', version: '1' });
      try {
        await client.connect(transport);
        const tools = await client.listTools();
        expect(tools.tools.map(tool => tool.name)).toContain('design_list_projects');
        expect(tools.tools.map(tool => tool.name)).not.toContain('design_rename_canvas');
        const result = await client.callTool({ name: 'design_list_projects' });
        expect(JSON.stringify(result)).toContain(fixture.a.workingCopyId);
        expect(JSON.stringify(result)).not.toContain(fixture.b.workingCopyId);
        const resources = await client.listResources();
        expect(resources.resources.map(resource => resource.uri)).toContain('helpra-design://guides/helpra-design');
        const grants = readPayload(z.array(connectedDeviceSchema), (await fixture.raw(oauthPaths.devices, browser.headers)).body);
        expect(grants).toContainEqual(expect.objectContaining({ label: 'SSH test', lastUsedAt: expect.any(String) }));
        expect((await spawnCredentialCli(['logout', '--origin', fixture.controlOrigin], env).exited).code).toBe(0);
        await expect(client.listTools()).rejects.toThrow(/Sign in to this server/u);
        expect(diagnostic).not.toMatch(/hd[apr]_/u);
        expect((await readdir(directory)).some(name => name.endsWith('.json'))).toBe(false);
      } finally { await client.close(); }
    } finally { await stopCli(login.child); }
  }, 40_000);

  it('stores a PAT from stdin per origin and logs out only the selected server', async () => {
    const other = await externalEditorFixture({ tls: true });
    try {
      const directory = path.join(fixture.directory, 'multi-origin-credentials');
      const one = await issuePat(fixture, await fixture.session('developer'), 'From standard input');
      const two = await issuePat(other, await other.session('designer'), 'Other origin');
      const env1 = externalCliEnv(fixture, directory), env2 = externalCliEnv(other, directory);
      const login1 = spawnCredentialCli(['login', fixture.controlOrigin, '--pat-stdin'], env1);
      login1.child.stdin.end(one.secret + '\n');
      const login2 = spawnCredentialCli(['login', other.controlOrigin, '--pat-env', 'HELPRA_TEST_PAT'],
        { ...env2, HELPRA_TEST_PAT: two.secret });
      const results = await Promise.all([login1.exited, login2.exited]);
      for (const result of results) {
        expect(result.code).toBe(0);
        expect(result.stdout + result.stderr).not.toMatch(/hdp_/u);
      }
      expect((await readdir(directory)).filter(name => name.endsWith('.json'))).toHaveLength(2);
      expect((await spawnCredentialCli(['logout', fixture.controlOrigin], env1).exited).code).toBe(0);
      expect((await fixture.raw(oauthPaths.identity, bearer(one.secret))).status).toBe(401);
      const who = await spawnCredentialCli(['whoami', other.controlOrigin], env2).exited;
      expect(who.code).toBe(0);
      expect(JSON.parse(who.stdout)).toMatchObject({ ok: true, data: { id: other.memberIds.designer } });
      expect((await readdir(directory)).filter(name => name.endsWith('.json'))).toHaveLength(1);
    } finally { await other.close(); }
  });
});
