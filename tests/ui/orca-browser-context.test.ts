import { afterEach, expect, test, vi } from 'vitest';
import { cleanExternalRoute, externalLoginPath, externalReturnPath } from '../../src/contracts/external-auth.js';
import { orcaBrowserContextHeader, orcaLegacyEnrollment, orcaModernEnrollment, orcaPageEnrollmentHeader, orcaPageProofHeader, orcaPageProofRejected,
  orcaPageEnrollmentSchema, orcaTabMarkerParam, orcaTabTitleSuffix, stripOrcaTabMarker } from '../../src/contracts/orca-browser-context.js';
import { artboardLink } from '../../src/shared/artboard-links.js';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const enrolled = () => new Response(null, { headers: { [orcaPageProofHeader]: 'a'.repeat(64) } });
function enrollment(headers: Record<string, string>) {
  const value = orcaPageEnrollmentSchema.parse(headers[orcaPageEnrollmentHeader]);
  if (typeof value === 'string') throw new Error('Expected a private challenge');
  return value;
}

async function openDocument(href: string, userAgent: string, host?: 'orca' | 'desktop') {
  vi.resetModules();
  const location = { href };
  const window = {};
  const state = { canvas: 'landing' };
  const replaceState = vi.fn((_: unknown, _unused: string, url: URL) => { location.href = url.href; });
  vi.stubGlobal('location', location);
  vi.stubGlobal('window', { ...window, get top() { return globalThis.window; },
    ...(host && { helpraDesignHost: { getContext: async () => ({ host }) } }),
  });
  vi.stubGlobal('document', { title: 'Helpra Design' });
  vi.stubGlobal('navigator', { userAgent });
  vi.stubGlobal('history', { state, replaceState });
  return { location, state, replaceState, ...await import('../../src/ui/orcaBrowserContext.js') };
}

test('a new Orca document replaces inherited markers and preserves its own through route changes', async () => {
  const clean = 'http://127.0.0.1:4000/?workingCopyId=copy&tag=a%20b&tag=other#my%2Fanchor';
  const initial = clean.replace('#', `&${orcaTabMarkerParam}=copied&%5FhelpraOrcaTab=duplicate#`);
  const first = await openDocument(initial, 'Chrome/156 Electron/45.6.1');
  first.syncOrcaTabUrl();
  expect(first.location.href).toBe(clean);
  const sent = await first.orcaBrowserHeaders(false, undefined, true);
  const [marker, challenge] = enrollment(sent);
  expect(sent[orcaBrowserContextHeader]).toBe('external');
  expect(challenge).not.toBe(marker);
  expect(first.location.href).toBe(clean);
  expect(document.title).toBe('Helpra Design' + orcaTabTitleSuffix(challenge));
  first.rememberOrcaPageProof(enrolled(), sent);
  expect(document.title).toBe('Helpra Design');
  expect(first.replaceState.mock.calls.every(([state]) => state === first.state)).toBe(true);
  expect(stripOrcaTabMarker(new URL(first.location.href)).href).toBe(clean);
  const next = first.localOrcaTabUrl(new URL('/?workingCopyId=another&canvasId=app#screen', clean));
  expect(next.searchParams.get(orcaTabMarkerParam)).toBe(marker);
  expect(next.hash).toBe('#screen');
  expect(first.localOrcaTabUrl(new URL('/', clean)).search).toBe('');

  const second = await openDocument(first.location.href, 'Chrome/156 Electron/45.6.1');
  const secondSent = await second.orcaBrowserHeaders(false, undefined, true);
  const [secondMarker] = enrollment(secondSent);
  expect(secondMarker).not.toBe(marker);
  expect(second.location.href).toBe(clean);
  second.rememberOrcaPageProof(enrolled(), secondSent);
  expect(new URL(second.location.href).searchParams.getAll(orcaTabMarkerParam)).toEqual([secondMarker]);
});

test('an Electron desktop host strips a pasted marker and stays external', async () => {
  const url = 'http://127.0.0.1:4000/?workingCopyId=copy';
  const tab = await openDocument(`${url}&${orcaTabMarkerParam}=copied#anchor`, 'Chrome/156 Electron/45.6.1', 'desktop');
  const sent = await tab.orcaBrowserHeaders(false, undefined, true);
  expect(sent[orcaBrowserContextHeader]).toBe('external');
  expect(sent[orcaPageEnrollmentHeader]).toBeUndefined();
  tab.rememberOrcaPageProof(enrolled(), sent);
  expect(tab.location.href).toBe(url + '#anchor');
  expect(document.title).toBe('Helpra Design');
});

test('an unrecognized Electron host keeps a clean URL without Orca page evidence', async () => {
  vi.useFakeTimers();
  const url = 'http://127.0.0.1:4000/?workingCopyId=copy';
  const tab = await openDocument(`${url}&${orcaTabMarkerParam}=copied#anchor`, 'Chrome/156 Electron/45.6.1');
  for (let attempt = 0; attempt < 3; attempt++) {
    const sent = await tab.orcaBrowserHeaders(false, undefined, true);
    expect(sent[orcaBrowserContextHeader]).toBe('external');
    expect(sent[orcaPageEnrollmentHeader]).not.toBe('pending');
    tab.rememberOrcaPageProof(new Response(null, { status: 200 }), sent);
    vi.advanceTimersByTime(tab.orcaEnrollmentBackoffMs);
  }
  expect(tab.orcaBrowserContext()).toBe('external');
  expect(tab.orcaBrowserNeedsProbe()).toBe(false);
  expect(document.title).toBe('Helpra Design');
  expect(tab.location.href).toBe(url + '#anchor');
  expect(tab.localOrcaTabUrl(new URL(url)).href).toBe(url);
});

test('a legacy response ends the title challenge without adding a URL marker or proof', async () => {
  const url = 'http://127.0.0.1:4000/?workingCopyId=copy';
  const tab = await openDocument(url, 'Chrome/156 Electron/45.6.1');
  const sent = await tab.orcaBrowserHeaders(false, undefined, true);
  expect(document.title).toBe('Helpra Design' + orcaTabTitleSuffix(enrollment(sent)[1]));
  tab.rememberOrcaPageProof(new Response(null, { headers: { [orcaPageEnrollmentHeader]: orcaLegacyEnrollment } }), sent);
  const subsequent = await tab.orcaBrowserHeaders(true, undefined, true);
  expect(subsequent[orcaBrowserContextHeader]).toBe('external');
  expect(subsequent[orcaPageEnrollmentHeader]).toBe('pending');
  expect(subsequent[orcaPageProofHeader]).toBeUndefined();
  expect(tab.orcaBrowserNeedsProbe()).toBe(false);
  expect(tab.location.href).toBe(url);
  expect(document.title).toBe('Helpra Design');
});

test('modern capability rearms an enrolled legacy tab once and accepts a fresh private challenge', async () => {
  const tab = await openDocument('http://127.0.0.1:4000/?workingCopyId=copy', 'Chrome/156 Electron/45.6.1');
  const initial = await tab.orcaBrowserHeaders(false, undefined, true);
  const response = (mode: string) => new Response(null, { headers: { [orcaPageEnrollmentHeader]: mode } });
  tab.rememberOrcaPageProof(response(orcaLegacyEnrollment), initial);
  const pending = await tab.orcaBrowserHeaders(false, undefined, true);
  expect(tab.orcaBrowserNeedsProbe()).toBe(false);
  tab.rememberOrcaPageProof(response(orcaModernEnrollment), pending);
  expect(tab.orcaBrowserNeedsProbe()).toBe(true);
  const modern = await tab.orcaBrowserHeaders(false, undefined, true);
  const [marker, challenge] = enrollment(modern);
  expect(challenge).not.toBe(enrollment(initial)[1]);
  expect(document.title).toBe('Helpra Design' + orcaTabTitleSuffix(challenge));
  tab.rememberOrcaPageProof(response(orcaModernEnrollment), pending);
  tab.rememberOrcaPageProof(enrolled(), modern);
  expect(tab.orcaBrowserContext()).toBe(marker);
  expect(tab.orcaBrowserNeedsProbe()).toBe(false);
  expect(document.title).toBe('Helpra Design');
});

test('a legacy enrollment response in flight cannot finish enrollment for a different copy', async () => {
  const tab = await openDocument('http://127.0.0.1:4000/?workingCopyId=copy', 'Chrome/156 Electron/45.6.1');
  const initial = await tab.orcaBrowserHeaders(false, undefined, true);
  tab.location.href = 'http://127.0.0.1:4000/?workingCopyId=another';
  const next = await tab.orcaBrowserHeaders(false, undefined, true);
  tab.rememberOrcaPageProof(new Response(null, { headers: { [orcaPageEnrollmentHeader]: orcaLegacyEnrollment } }), initial);
  expect(tab.orcaBrowserNeedsProbe()).toBe(true);
  expect(document.title).toBe('Helpra Design' + orcaTabTitleSuffix(enrollment(next)[1]));
  expect(enrollment(next)[1]).not.toBe(enrollment(initial)[1]);
});

test('an invalid proof discards the public marker and uses one fresh recovery round', async () => {
  vi.useFakeTimers();
  const url = 'http://127.0.0.1:4000/?workingCopyId=copy';
  const tab = await openDocument(url, 'Chrome/156 Electron/45.6.1');
  const initial = await tab.orcaBrowserHeaders(false, undefined, true);
  tab.rememberOrcaPageProof(enrolled(), initial);
  const accepted = await tab.orcaBrowserHeaders(false, undefined, true);
  const reject = new Response(null, { headers: { [orcaPageProofHeader]: orcaPageProofRejected } });
  tab.rememberOrcaPageProof(reject, accepted);
  expect(tab.location.href).toBe(url);
  expect((await tab.orcaBrowserHeaders(false, undefined, true))[orcaPageEnrollmentHeader]).toBe('recovering');
  vi.advanceTimersByTime(tab.orcaEnrollmentBackoffMs);
  const retry = await tab.orcaBrowserHeaders(false, undefined, true);
  expect(enrollment(retry)).not.toEqual(enrollment(initial));
  expect(enrollment(retry)[2]).toBe('recovering');
  tab.rememberOrcaPageProof(enrolled(), retry);
  expect(tab.orcaBrowserContext()).toBe(enrollment(retry)[0]);
  tab.rememberOrcaPageProof(reject, { [orcaPageProofHeader]: 'b'.repeat(64) });
  expect(tab.orcaBrowserContext()).toBe(enrollment(retry)[0]);
  tab.rememberOrcaPageProof(reject, await tab.orcaBrowserHeaders(false, undefined, true));
  expect(tab.orcaBrowserNeedsProbe()).toBe(false);
});

test('stripping the first marker preserves a literal leading question mark in the next key', () => {
  const url = stripOrcaTabMarker(new URL(`https://design.example/?${orcaTabMarkerParam}=abc&?foo=1`));
  expect(url.search).toBe('??foo=1');
  expect([...url.searchParams]).toEqual([['?foo', '1']]);
});

test('ordinary browsers, share links and OAuth return URLs discard a pasted editor marker', async () => {
  const oauth = `/oauth/authorize?client_id=client&state=a%20b&${orcaTabMarkerParam}=copied#anchor`;
  const clean = '/oauth/authorize?client_id=client&state=a%20b';
  expect(externalReturnPath(oauth)).toBe(clean + '#anchor');
  expect(externalLoginPath(oauth)).toBe(`/login?returnTo=${encodeURIComponent(clean)}#anchor`);
  expect(externalReturnPath(`//other.example/?${orcaTabMarkerParam}=copied`)).toBeUndefined();

  const href = `http://127.0.0.1:4000/?workingCopyId=copy&${orcaTabMarkerParam}=copied#root`;
  const tab = await openDocument(href, 'Chrome/156');
  expect((await tab.orcaBrowserHeaders())[orcaBrowserContextHeader]).toBe('external');
  expect(tab.location.href).toBe('http://127.0.0.1:4000/?workingCopyId=copy#root');
  const shared = artboardLink(href, { workingCopyId: 'copy', canvasId: 'app', pageId: 'home', artboardId: 'desktop' });
  expect(shared).toBe('http://127.0.0.1:4000/?workingCopyId=copy&canvasId=app&pageId=home&artboardId=desktop');
});

test('external login strips top-level and encoded return markers without accepting invalid paths', () => {
  const destination = `/settings/profile?${orcaTabMarkerParam}=copied&?foo=1&view=a%20b#selection`;
  const invalid = `/projects?${orcaTabMarkerParam}=copied`;
  const url = cleanExternalRoute(new URL(`https://design.example/login?${orcaTabMarkerParam}=outer&returnTo=${encodeURIComponent(destination)}&returnTo=${encodeURIComponent(invalid)}#form`));
  expect(url.searchParams.has(orcaTabMarkerParam)).toBe(false);
  expect(url.searchParams.getAll('returnTo')).toEqual(['/settings/profile??foo=1&view=a%20b#selection', '/projects']);
  expect(url.hash).toBe('#form');
  expect(externalReturnPath(destination)).toBe('/settings/profile??foo=1&view=a%20b#selection');
  expect(externalReturnPath(invalid)).toBeUndefined();
});
