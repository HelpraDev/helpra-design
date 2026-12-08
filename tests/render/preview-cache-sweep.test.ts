import { chmod, link, mkdtemp, mkdir, open, opendir, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { previewCacheDefaults } from '../../src/render/preview-cache-config.js';
import { PreviewCache } from '../../src/render/preview-cache.js';
import { PreviewLinkChanges } from '../../src/render/preview-link-changes.js';
import { previewDocumentLifetimeMs } from '../../src/contracts/preview-lease.js';
import { currentPreviewMarker, previewOutputStagingSuffix } from '../../src/render/preview-build-paths.js';
import { readPreviewCandidate } from '../../src/render/preview-cache-record.js';
import { sweepPreviewCache, type PreviewCacheSweepPorts } from '../../src/render/preview-cache-sweep.js';
import { ageTree, cacheBuild, cacheId, legacyPreviewHtml, old } from './preview-cache-fixture.js';

const injectedAcl = vi.hoisted(() => vi.fn<(name: string) => boolean>());
const failVerification = vi.hoisted(() => vi.fn<(id: string) => boolean>());
const backendUnavailable = vi.hoisted(() => vi.fn<() => boolean>());
const rejectFilesystem = vi.hoisted(() => vi.fn<() => string | undefined>());
const beforeUnlink = vi.hoisted(() => vi.fn<(directory: string, signal?: AbortSignal) => void | Promise<void>>());
const mountFor = vi.hoisted(() => vi.fn<(directory: string) => string | undefined>());
const afterRename = vi.hoisted(() => vi.fn<(filename: string) => void | Promise<void>>());
const beforeRename = vi.hoisted(() => vi.fn<(filename: string) => void | Promise<void>>());
vi.mock('node:fs/promises', async importOriginal => {
 const fs = await importOriginal<typeof import('node:fs/promises')>();
 return {
  ...fs,
  async readFile(filename: string, encoding?: BufferEncoding) {
   const fd = /^\/proc\/self\/fdinfo\/(\d+)$/.exec(filename)?.[1];
   if (fd) {
    const mount = mountFor(await fs.realpath('/proc/self/fd/' + fd));
    if (mount) return 'mnt_id: ' + mount + '\n';
   }
   return encoding ? fs.readFile(filename, encoding) : fs.readFile(filename);
  },
  async rename(source: string, target: string) {
   await beforeRename(source);
   await fs.rename(source, target);
   await afterRename(target);
  },
 };
});

vi.mock('../../src/render/preview-delete-backend.js', async importOriginal => {
 const backend = await importOriginal<typeof import('../../src/render/preview-delete-backend.js')>();
 return { ...backend, previewCandidateVerifier(...args: Parameters<typeof backend.previewCandidateVerifier>) {
  const verifier = backend.previewCandidateVerifier(...args);
  return { ...verifier, verify: (id: string) => {
   if (failVerification(id)) throw new backend.PreviewDeletionUnavailable('verification deadline');
   return verifier.verify(id);
  } };
 }, async openPreviewDeletion(signal?: AbortSignal, namespace?: import('../../src/render/preview-delete-backend.js').PreviewDeleteRequest,
  onUnlinked?: Parameters<typeof backend.openPreviewDeletion>[2]) {
  if (backendUnavailable()) throw new backend.PreviewDeletionUnavailable();
  const refusal = rejectFilesystem();
  if (refusal) throw new backend.PreviewDeletionUnavailable(refusal);
  const real = await backend.openPreviewDeletion(signal, namespace, onUnlinked);
  return { ...real, verifyPrivate: async (...args: Parameters<typeof real.verifyPrivate>) => {
   if (injectedAcl(args[0].name)) throw new backend.PreviewDeletionUnavailable('Quarantine directory has an extended ACL');
   return real.verifyPrivate(...args);
  }, async remove(input: Parameters<typeof real.remove>[0], signal?: AbortSignal) {
   if (!input.directory) await beforeUnlink(input.parent, signal);
   await real.remove(input, signal);
  } };
 } };
});

let root: string;
let state: string;
const overQuota = { ...previewCacheDefaults, keepRecent: 0, maxBuilds: 1, maxBytes: 1 };
beforeEach(async () => {
 root = await mkdtemp(path.join(tmpdir(), 'helpra-preview-gc-'));
 state = path.join(root, 'state');
});
afterEach(async () => {
 beforeRename.mockReset();
 afterRename.mockReset();
 beforeUnlink.mockReset();
 failVerification.mockReset();
 backendUnavailable.mockReset();
 injectedAcl.mockReset();
 rejectFilesystem.mockReset();
 mountFor.mockReset();
 await rm(root, { recursive: true, force: true });
});

function sweep(overrides: Partial<PreviewCacheSweepPorts> = {}) {
 const signal = new AbortController().signal;
 return sweepPreviewCache({
  stateDir: state, config: overQuota, signal,
  isRegistered: (copy, project) => ['copy-a', 'copy-b', 'copy-c'].includes(copy) && ['project-a', 'project-b'].includes(project),
  current: (build, id) => readPreviewCandidate(build, id, signal),
  protected: (_id, usedAt) => usedAt > Date.now() - previewCacheDefaults.graceMs,
  beginEviction: () => () => {}, evicted: () => {}, ...overrides,
 });
}

const builds = async () => (await readdir(path.join(state, 'builds'))).filter(name => name !== '.preview-gc').sort();
const quarantineEntries = async () => (await readdir(path.join(state, 'builds', '.preview-gc')))
 .filter(name => name !== 'links.sqlite' && name !== 'worker.lease' && name !== 'worker.lease-journal');

it('evicts a build after its pin lifetime even when the wall clock was rolled back', async () => {
 const pinned = await cacheBuild(state, 80, { bytes: 2 });
 const unpinned = await cacheBuild(state, 81, { bytes: 2 });
 const cache = new PreviewCache({ stateDir: state, isRegistered: () => false, evicted() {} },
  { ...overQuota, graceMs: 1, intervalMs: 600_000, buildDebounceMs: 1 });
 const realNow = Date.now;
 const elapsed = performance.now.bind(performance);
 const wall = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 86_400_000);
 const monotonic = vi.spyOn(performance, 'now');
 try {
  cache.pinFor(pinned.id, previewDocumentLifetimeMs);
  wall.mockImplementation(realNow);
  monotonic.mockImplementation(() => elapsed() + 121_000);
  cache.start();
  await vi.waitFor(async () => expect(await builds()).not.toContain(unpinned.id), { timeout: 5000 });
  expect(await builds()).toContain(pinned.id);
  monotonic.mockImplementation(() => elapsed() + 181_000);
  cache.built();
  await vi.waitFor(async () => expect(await builds()).not.toContain(pinned.id), { timeout: 5000 });
 } finally {
  await cache.close();
  wall.mockRestore();
  monotonic.mockRestore();
 }
});

it('keeps the latest usable artboard per registered project and copy, leases, pins, and fresh output above both budgets', async () => {
 const stale = await cacheBuild(state, 0, { bytes: 70, record: { visibilityVersion: 1 } });
 const staleShadow = await cacheBuild(state, 1, { record: { workingCopyId: 'removed-copy' } });
 const currentA = await cacheBuild(state, 2, { bytes: 70, record: { visibilityVersion: 2 } });
 const currentB = await cacheBuild(state, 3, { bytes: 70, record: { projectId: 'project-b', workingCopyId: 'copy-b' } });
 const currentCopy = await cacheBuild(state, 4, { record: { workingCopyId: 'copy-c' } });
 const staged = await cacheBuild(state, 5, { staging: true });
 const pin = await cacheBuild(state, 6);
 const recent = await cacheBuild(state, 7, { mtime: new Date() });
 const unpublished = await cacheBuild(state, 8, { staging: true, record: { createdAt: new Date().toISOString() } });
 const active = await cacheBuild(state, 9);
 expect(await sweep({
  protected: (id, usedAt) => id === staged.id || id === active.id || usedAt > Date.now() - previewCacheDefaults.graceMs,
  persistedPins: async () => new Set([pin.id]),
  selectCurrent: async record => record.visibilityVersion === 1 ? 'alternate' : 'preferred',
 })).toEqual({ removed: 3, bytesFreed: 72, errors: 0 });
 expect(await builds()).toEqual([currentA.id, currentB.id, currentCopy.id, staged.id, pin.id, recent.id, active.id]);
 for (const removed of [stale, staleShadow, unpublished]) {
  await expect(readFile(path.join(state, 'renders', removed.id + '.json'))).resolves.toBeInstanceOf(Buffer);
 }
});

it.each([
 { maxBuilds: 2, maxBytes: 100, keepRecent: 10, evictions: [10] },
 { maxBuilds: 10, maxBytes: 9, keepRecent: 10, evictions: [10, 11] },
 { maxBuilds: 10, maxBytes: 100, keepRecent: 1, evictions: [10, 11] },
])('evicts in access order with $maxBuilds builds, $maxBytes bytes, and $keepRecent recent entries', async ({ evictions, ...config }) => {
 const byLru = [10, 11, 9];
 for (const [index, number] of byLru.entries()) {
  await cacheBuild(state, number, { bytes: 5, mtime: new Date(old.getTime() + index * 1000) });
 }
 const removed: string[] = [];
 await sweep({ config: { ...overQuota, ...config }, evicted: ids => { removed.push(...ids); } });
 expect(removed).toEqual(evictions.map(cacheId));
 expect(await builds()).toEqual(byLru.filter(id => !evictions.includes(id)).map(cacheId).sort());
});

it('skips unrelated layouts, symlinks, and unsafe roots and continues after ENOENT, EACCES, EPERM and EBUSY', async () => {
 const paths = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(number => cacheBuild(state, number)));
 const [gone, denied, accessDenied, busy, clean, linked, unrelated] = paths;
 if (!gone || !denied || !accessDenied || !busy || !clean || !linked || !unrelated) throw new Error('Missing builds');
 const sentinel = path.join(root, 'immutable');
 await mkdir(sentinel);
 await writeFile(path.join(sentinel, 'review.png'), 'keep');
 await symlink(sentinel, path.join(linked.build, 'output', 'link'), 'junction');
 await symlink(sentinel, path.join(state, 'builds', cacheId(8)), 'junction');
 await writeFile(path.join(unrelated.build, 'review.json'), 'keep');
 await mkdir(path.join(state, 'builds', 'render-previous'));
 await mkdir(path.join(state, 'builds', 'render-' + '-'.repeat(36)));
 await mkdir(path.join(state, 'builds', '..backup'));
 beforeRename.mockImplementation(filename => {
  const code = filename.endsWith(denied.id) ? 'EPERM' : filename.endsWith(accessDenied.id) ? 'EACCES' : filename.endsWith(busy.id) ? 'EBUSY' : undefined;
  if (code) throw Object.assign(new Error('fixture failure'), { code });
 });
 expect(await sweep({
  async current(build, id) {
   if (id === gone.id) await rm(build, { force: true, recursive: true });
   return undefined;
  },
 })).toEqual({ removed: 1, bytesFreed: 1, errors: 4 });
 expect(await builds()).toEqual(['..backup', 'render-' + '-'.repeat(36), denied.id, accessDenied.id, busy.id, linked.id, unrelated.id, cacheId(8), 'render-previous']);
 expect(await readFile(path.join(sentinel, 'review.png'), 'utf8')).toBe('keep');
 expect(await readFile(path.join(unrelated.build, 'review.json'), 'utf8')).toBe('keep');
 const wrongState = path.join(root, 'wrong-state');
 await mkdir(wrongState);
 await symlink(path.join(state, 'builds'), path.join(wrongState, 'builds'), 'junction');
 expect(await sweep({ stateDir: wrongState })).toEqual({ removed: 0, bytesFreed: 0, errors: 1 });
 expect(await sweep({ stateDir: path.join(root, 'missing-state') })).toEqual({ removed: 0, bytesFreed: 0, errors: 0 });
});

it('rechecks a path and leases after inventory and bounds concurrent discovery', async () => {
 const used = await cacheBuild(state, 1);
 const replaced = await cacheBuild(state, 2);
 const remaining = await cacheBuild(state, 3);
 for (let index = 4; index <= 24; index++) await cacheBuild(state, index);
 let active = 0, peak = 0, leased = false;
 const claimed: string[] = [];
 const original = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
 expect((await sweep({
  async current() {
   peak = Math.max(peak, ++active);
   await new Promise<void>(resolve => setImmediate(resolve));
   active--;
   return undefined;
  },
  async persistedPins() {
   // Simulate activity and a replaced candidate while the scan was yielding.
   leased = true;
   await original.rename(replaced.build, path.join(root, 'outside'));
   await symlink(path.join(root, 'outside'), replaced.build, 'junction');
   return new Set();
  },
  protected: id => leased && id === used.id,
  beginEviction(id) { claimed.push(id); return () => {}; },
 })).removed).toBe(22);
 expect(peak).toBeGreaterThan(1);
 expect(peak).toBeLessThanOrEqual(4);
 expect(claimed).toContain(remaining.id);
 expect(claimed).not.toContain(replaced.id);
 expect(await builds()).toEqual([used.id, replaced.id]);
 await expect(readFile(path.join(root, 'outside', 'output', 'index.html'))).resolves.toBeInstanceOf(Buffer);
});

it('does not remove nested files changed to a fresh mtime or proceed when persisted pins are unavailable', async () => {
 const fresh = await cacheBuild(state, 13);
 await ageTree(path.join(fresh.build, 'output'), new Date());
 const oldBuild = await cacheBuild(state, 14);
 expect(await sweep({ persistedPins: () => Promise.reject(new Error('busy store')) })).toEqual({ removed: 0, bytesFreed: 0, errors: 1 });
 expect(await builds()).toEqual([fresh.id, oldBuild.id]);
 expect((await sweep()).removed).toBe(1);
 expect(await builds()).toEqual([fresh.id]);
});

it('keeps the marked current scene over newer historical builds and collects abandoned static staging', async () => {
 const current = await cacheBuild(state, 1, { record: {} });
 const historical = await cacheBuild(state, 2, { record: { createdAt: new Date().toISOString() } });
 const abandoned = await cacheBuild(state, 3);
 const staging = path.join(abandoned.build, 'output');
 await rename(staging, staging + previewOutputStagingSuffix);
 await ageTree(abandoned.build, old);
 const marker = path.join(current.build, currentPreviewMarker);
 await writeFile(marker, '');
 await utimes(marker, old, old);
 await ageTree(current.build, old);
 expect(await sweep({ selectCurrent: async record => record.renderId === current.id ? 'preferred' : 'alternate' })).toEqual({ removed: 2, bytesFreed: 2, errors: 0 });
 expect(await builds()).toEqual([current.id]);
 await expect(readFile(path.join(state, 'renders', historical.id + '.json'))).resolves.toBeInstanceOf(Buffer);
});

it('keeps an ambiguous legacy artboard until a valid default can be proved, and retires a removed artboard', async () => {
 const light = await cacheBuild(state, 41, { record: {} });
 const dark = await cacheBuild(state, 42, { record: { theme: 'dark', createdAt: new Date(old.getTime() + 1000).toISOString() } });
 const manifest = path.join(state, 'renders', light.id + '.output.json');
 const bound = { files: ['index.html'], entryFile: 'index.html', sources: {}, diagnostics: [] };
 const metadata = JSON.stringify(bound);
 for (const entry of [light, dark]) {
  await writeFile(path.join(state, 'renders', entry.id + '.output.json'), metadata);
  await writeFile(path.join(entry.build, 'output', 'index.html'), legacyPreviewHtml(entry.id));
  await ageTree(entry.build, old);
 }
 const selectCurrent: NonNullable<PreviewCacheSweepPorts['selectCurrent']> = async record =>
  record.theme === 'light' ? 'preferred' : 'alternate';
 await writeFile(manifest, '{invalid');
 expect((await sweep({ selectCurrent })).removed).toBe(0);
 await writeFile(manifest, JSON.stringify({ ...bound, renderId: dark.id, dependencyDigest: 'sha256:' + 'b'.repeat(64) }));
 expect((await sweep({ selectCurrent })).removed).toBe(0);
 await writeFile(manifest, metadata);
 expect((await sweep({ selectCurrent })).removed).toBe(1);
 expect(await builds()).toEqual([light.id]);
 const marker = path.join(light.build, currentPreviewMarker);
 await writeFile(marker, '');
 await ageTree(light.build, old);
 expect((await sweep({ selectCurrent: async () => 'unknown' })).removed).toBe(0);
 expect((await sweep({ selectCurrent: async () => 'removed', persistedPins: async () => new Set([light.id]) })).removed).toBe(0);
 expect((await sweep({ selectCurrent: async () => 'removed' })).removed).toBe(1);
});

it('rejects a nested substituted directory while keeping the original live path', async () => {
 const candidate = await cacheBuild(state, 43);
 const child = path.join(candidate.build, 'output');
 const untouched = path.join(root, 'untouched');
 await mkdir(untouched);
 await writeFile(path.join(untouched, 'keep'), 'sentinel');
 await ageTree(untouched, old);
 expect(await sweep({
  async persistedPins() {
   await rename(child, path.join(root, 'saved-output'));
   await rename(untouched, child);
   return new Set();
  },
 })).toEqual({ removed: 0, bytesFreed: 0, errors: 1, safetyRefusal: 'Preview changed after inventory' });
 expect(await readFile(path.join(child, 'keep'), 'utf8')).toBe('sentinel');
 expect(await builds()).toEqual([candidate.id]);
});

it.skipIf(process.platform !== 'linux')('rejects a mount ID mismatch even when nested entries share the root device', async () => {
 const candidate = await cacheBuild(state, 44);
 mountFor.mockImplementation(directory => directory === path.join(candidate.build, 'output') ? '99999999' : undefined);
 expect(await sweep()).toEqual({ removed: 0, bytesFreed: 0, errors: 1, safetyRefusal: 'Directory mount changed' });
 expect(await builds()).toEqual([candidate.id]);
 await expect(readFile(path.join(candidate.build, 'output', 'index.html'))).resolves.toBeDefined();
});

it('isolates failed deletions from live lookup and retries verified quarantine on a later sweep', async () => {
 const candidate = await cacheBuild(state, 45);
 let checked = false;
 beforeUnlink.mockImplementation(async directory => {
  expect(directory).toContain(path.join('builds', '.preview-gc', candidate.id));
  await expect(readFile(path.join(candidate.build, 'output', 'index.html'))).rejects.toMatchObject({ code: 'ENOENT' });
  checked = true;
  throw Object.assign(new Error('denied'), { code: 'EPERM' });
 });
 const evicted: string[] = [];
 expect(await sweep({ evicted: ids => { evicted.push(...ids); } })).toEqual({ removed: 0, bytesFreed: 0, errors: 1, quarantinedBytes: 1 });
 expect(checked).toBe(true);
 expect(evicted).toEqual([candidate.id]);
 expect((await quarantineEntries()).some(name => name.startsWith(candidate.id + ".") && !name.endsWith(".json"))).toBe(true);
 beforeUnlink.mockReset();
 expect((await sweep()).errors).toBe(0);
 expect(await builds()).toEqual([]);
});

it('never replaces a complete default with a candidate missing assets or spoofing legacy SDK strings', async () => {
 const complete = await cacheBuild(state, 51, { record: {} });
 const incomplete = await cacheBuild(state, 52, { record: { createdAt: new Date(old.getTime() + 2000).toISOString() } });
 const spoofed = await cacheBuild(state, 53, { record: { createdAt: new Date(old.getTime() + 3000).toISOString() } });
 await writeFile(path.join(state, 'renders', incomplete.id + '.output.json'), JSON.stringify({
  files: ['index.html', 'missing.css'], entryFile: 'index.html', sources: {}, diagnostics: [],
 }));
 await writeFile(path.join(incomplete.build, 'output', 'index.html'), legacyPreviewHtml(incomplete.id));
 await writeFile(path.join(state, 'renders', spoofed.id + '.output.json'), JSON.stringify({
  files: ['index.html'], entryFile: 'index.html', sources: {}, diagnostics: [],
 }));
 await writeFile(path.join(spoofed.build, 'output', 'index.html'), `<!doctype html><p>data-helpra-sdk ${spoofed.id} test-channel</p>`);
 await ageTree(incomplete.build, old);
 await ageTree(spoofed.build, old);
 expect((await sweep()).removed).toBe(2);
 expect(await builds()).toEqual([complete.id]);
});

it('holds an unapproved moved identity and never overwrites a replacement at the live path', async () => {
 const candidate = await cacheBuild(state, 54);
 const original = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
 let moved = "";
 const sourceReplacement = path.join(root, 'replacement');
 await mkdir(path.join(sourceReplacement, 'output'), { recursive: true });
 await writeFile(path.join(sourceReplacement, 'output', 'keep'), 'retain');
 beforeRename.mockImplementation(async filename => {
  if (!filename.endsWith(candidate.id)) return;
  await original.rename(candidate.build, path.join(root, 'original'));
  await original.rename(sourceReplacement, candidate.build);
 });
 afterRename.mockImplementation(async filename => {
  if (!filename.endsWith(candidate.id)) return;
  moved = await original.realpath(filename);
  if (process.platform !== "win32") {
   const slot = await stat(path.dirname(moved));
   expect(slot.mode & 0o777).toBe(0o700);
   expect(slot.uid).toBe(process.geteuid?.());
  }
  await mkdir(candidate.build);
  await writeFile(path.join(candidate.build, 'keep'), 'live');
 });
 expect((await sweep()).errors).toBeGreaterThan(0);
 beforeRename.mockReset();
 afterRename.mockReset();
 expect((await sweep()).held).toBe(1);
 await expect(readFile(path.join(moved, 'output', 'keep'), 'utf8')).resolves.toBe('retain');
 await expect(readFile(path.join(candidate.build, 'keep'), 'utf8')).resolves.toBe('live');
});

it('replays journal-confirmed removal and index invalidation after an interrupted sweep', async () => {
 const candidate = await cacheBuild(state, 55);
 beforeUnlink.mockImplementation(directory => {
  if (directory.endsWith(path.join(candidate.id, 'output'))) throw Object.assign(new Error('interrupt'), { code: 'EPERM' });
 });
 await sweep({ evicted: () => { throw new Error('Interrupted before writing the index'); } });
 beforeUnlink.mockReset();
 expect((await quarantineEntries()).some(name => name.startsWith(candidate.id + ".") && !name.endsWith(".json"))).toBe(true);
 const invalidated: string[] = [];
 expect(await sweep({ evicted: ids => { invalidated.push(...ids); } })).toEqual({ removed: 1, bytesFreed: 1, errors: 0 });
 expect(invalidated).toEqual([candidate.id]);
 expect(await quarantineEntries()).toEqual([]);
 expect(await builds()).toEqual([]);
});

it('fails closed with a structured reason if the descriptor backend cannot start', async () => {
 const candidate = await cacheBuild(state, 63);
 backendUnavailable.mockReturnValue(true);
 expect(await sweep()).toMatchObject({ removed: 0, errors: 1, safetyRefusal: expect.stringContaining('native backend unavailable') });
 expect(await builds()).toContain(candidate.id);
});

it('refuses an unverifiable Windows filesystem before creating any eviction slot', async () => {
 const candidate = await cacheBuild(state, 72);
 rejectFilesystem.mockReturnValue('Windows requires a verified local NTFS volume');
 expect(await sweep()).toMatchObject({ removed: 0, safetyRefusal: expect.stringContaining('NTFS') });
 expect(await builds()).toEqual([candidate.id]);
 expect(await quarantineEntries()).toEqual([]);
});

it.skipIf(process.platform !== 'linux')('refuses OverlayFS during admission and journal recovery', async () => {
 const candidate = await cacheBuild(state, 78);
 const overlay = 'Preview quarantine requires a verified local POSIX filesystem (0x794c7630)';
 rejectFilesystem.mockReturnValue(overlay);
 expect(await sweep()).toMatchObject({ removed: 0, safetyRefusal: expect.stringContaining('0x794c7630') });
 expect(await builds()).toEqual([candidate.id]);
 expect(await quarantineEntries()).toEqual([]);

 rejectFilesystem.mockReset();
 beforeUnlink.mockImplementation(() => { throw Object.assign(new Error('Busy output'), { code: 'EPERM' }); });
 await sweep();
 beforeUnlink.mockReset();
 expect(await quarantineEntries()).toContain(candidate.id + '.json');
 rejectFilesystem.mockReturnValue(overlay);
 expect(await sweep()).toMatchObject({ removed: 0, safetyRefusal: expect.stringContaining('0x794c7630') });
 expect(await quarantineEntries()).toContain(candidate.id + '.json');
 rejectFilesystem.mockReset();
 expect(await sweep()).toMatchObject({ removed: 1 });
});

it('keeps the complete legacy build when newer SDK candidates are truncated', async () => {
 const complete = await cacheBuild(state, 64, { record: {} });
 const unclosed = await cacheBuild(state, 65, { record: { createdAt: new Date(old.getTime() + 1000).toISOString() } });
 const unfinished = await cacheBuild(state, 66, { record: { createdAt: new Date(old.getTime() + 2000).toISOString() } });
 const install = async (entry: typeof complete, source: string) => {
  await writeFile(path.join(state, 'renders', entry.id + '.output.json'), JSON.stringify({
   files: ['index.html'], entryFile: 'index.html', sources: {}, diagnostics: [],
  }));
  await writeFile(path.join(entry.build, 'output', 'index.html'), source);
  await ageTree(entry.build, old);
 };
 await install(complete, legacyPreviewHtml(complete.id));
 await install(unclosed, legacyPreviewHtml(unclosed.id).split('</script>')[0] ?? '');
 await install(unfinished, legacyPreviewHtml(unfinished.id).replace('})()</script>', 'const truncated=;</script>'));
 expect((await sweep()).removed).toBe(2);
 expect(await builds()).toEqual([complete.id]);
});

it('serializes drain behind a moving journal and accounts for the files left after partial deletion', async () => {
 const { PreviewQuarantine } = await import('../../src/render/preview-quarantine.js');
 const { measurePreview } = await import('../../src/render/preview-cache-tree.js');
 const { deferred } = await import('./preview-cache-fixture.js');
 const candidate = await cacheBuild(state, 67, { bytes: 7 });
 await writeFile(path.join(candidate.build, 'output', 'more.html'), '123');
 await ageTree(candidate.build, old);
 const started = deferred<void>(), resume = deferred<void>();
 const signal = new AbortController().signal;
 const root = path.join(state, 'builds');
 const mover = await PreviewQuarantine.open(root);
 try {
  const measured = await measurePreview(candidate.build, signal);
  if (!measured) throw new Error('Missing build');
  beforeRename.mockImplementation(filename => {
   if (filename.endsWith(candidate.id)) { started.resolve(); return resume.promise; }
  });
  const evicting = mover.evict(candidate.id, measured, signal, () => () => {}, () => {});
  await started.promise;
  const completed = vi.fn();
  const draining = mover.drain(signal, completed, () => {}).then(usage => { completed(); return usage; });
  const journal = path.join(root, '.preview-gc', candidate.id + '.json');
  expect(JSON.parse(await readFile(journal, 'utf8'))).toMatchObject({ phase: 'moving' });
  expect(completed).not.toHaveBeenCalled();
  let attempts = 0;
  beforeUnlink.mockImplementation(directory => {
   if (directory.endsWith(path.join(candidate.id, 'output')) && ++attempts >= 2) {
    throw Object.assign(new Error('Busy output file'), { code: 'EPERM' });
   }
  });
  resume.resolve();
  await expect(evicting).rejects.toMatchObject({ code: 'EPERM' });
  const partial = await draining;
  expect(partial.count).toBe(1);
  expect([3, 7]).toContain(partial.bytes);
  expect(JSON.parse(await readFile(journal, 'utf8'))).toMatchObject({ phase: 'confirmed' });
  beforeUnlink.mockReset();
  expect(await mover.drain(signal, completed, () => {})).toMatchObject({ removed: 1, freed: partial.bytes, bytes: 0 });
  expect(completed).toHaveBeenCalledWith(candidate.id);
  await expect(readFile(journal)).rejects.toMatchObject({ code: 'ENOENT' });
 } finally { resume.resolve(); await mover.dispose(); }
});

it.skipIf(process.platform === "win32")("refuses a quarantine namespace with group access", async () => {
 const candidate = await cacheBuild(state, 68);
 const quarantine = path.join(state, "builds", ".preview-gc");
 await mkdir(quarantine);
 await chmod(quarantine, 0o750);
 expect(await sweep()).toMatchObject({ removed: 0, safetyRefusal: expect.stringContaining("0700") });
 expect(await builds()).toContain(candidate.id);
});

it("removes an incomplete pre-move journal without consuming the one retained build", async () => {
 const candidate = await cacheBuild(state, 69, { bytes: 4 });
 const quarantine = path.join(state, "builds", ".preview-gc");
 await mkdir(quarantine, { mode: 0o700 });
 await mkdir(path.join(quarantine, cacheId(70) + ".00000000-0000-4000-8000-000000000001"), { mode: 0o700 });
 await writeFile(path.join(quarantine, cacheId(70) + ".json"), "");
 expect(await sweep({ config: { ...overQuota, maxBytes: 10, maxBuilds: 1, keepRecent: 1 } })).toMatchObject({ removed: 0, errors: 0 });
 expect(await quarantineEntries()).toEqual([]);
 expect(await builds()).toEqual([candidate.id]);
});

it("aborts a stalled native deletion and resumes the confirmed journal on the next sweep", async () => {
 const candidate = await cacheBuild(state, 71);
 const { deferred } = await import("./preview-cache-fixture.js");
 const active = deferred<void>();
 const abort = new AbortController();
 beforeUnlink.mockImplementation((_directory, signal) => new Promise<void>((_resolve, reject) => {
  signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  active.resolve();
 }));
 const sweeping = sweep({ signal: abort.signal });
 await active.promise;
 abort.abort();
 await sweeping;
 const entries = await quarantineEntries();
 expect(entries).toContain(candidate.id + ".json");
 expect(JSON.parse(await readFile(path.join(state, "builds", ".preview-gc", candidate.id + ".json"), "utf8"))).toMatchObject({ phase: "confirmed" });
 beforeUnlink.mockReset();
 expect(await sweep()).toMatchObject({ removed: 1, errors: 0 });
 expect(await quarantineEntries()).toEqual([]);
});

it('refuses a slot with inherited ACLs before rename and when resuming a confirmed journal', async () => {
 const candidate = await cacheBuild(state, 73);
 const slotHasAcl = (name: string) => name.startsWith(candidate.id + '.');
 injectedAcl.mockImplementation(slotHasAcl);
 expect(await sweep()).toMatchObject({ removed: 0, safetyRefusal: expect.stringContaining('ACL') });
 expect(await builds()).toEqual([candidate.id]);

 injectedAcl.mockReset();
 beforeUnlink.mockImplementation(() => { throw Object.assign(new Error('Busy output'), { code: 'EPERM' }); });
 await sweep();
 beforeUnlink.mockReset();
 expect(await quarantineEntries()).toContain(candidate.id + '.json');
 injectedAcl.mockImplementation(slotHasAcl);
 expect(await sweep()).toMatchObject({ removed: 0, safetyRefusal: expect.stringContaining('ACL') });
 expect(await quarantineEntries()).toContain(candidate.id + '.json');
 injectedAcl.mockReset();
 expect(await sweep()).toMatchObject({ removed: 1 });
});

it('keeps all quarantined slots untouched while another process owns the worker fence', async () => {
 const candidate = await cacheBuild(state, 74);
 const { tryAcquireFileLease } = await import('../../src/project/file-lease.js');
 const directory = path.join(state, 'builds', '.preview-gc');
 await mkdir(directory, { mode: 0o700 });
 const release = await tryAcquireFileLease(path.join(directory, 'worker.lease'));
 if (!release) throw new Error('Fixture worker fence could not be acquired');
 try {
  expect(await sweep()).toMatchObject({ removed: 0, safetyRefusal: expect.stringContaining('previous native worker still owns') });
  expect(await builds()).toEqual([candidate.id]);
 } finally { release(); }
 expect(await sweep()).toMatchObject({ removed: 1 });
});

it.skipIf(process.platform !== 'linux')('collects hard-linked assets across builds and nested directories without following their other names', async () => {
 await mkdir(path.join(state, 'builds'), { recursive: true, mode: 0o700 });
 const outside = path.join(root, 'shared-font');
 await writeFile(outside, 'font');
 for (let i = 0; i < 8; i++) {
  const { build } = await cacheBuild(state, i);
  const assets = path.join(build, 'output', 'assets');
  await mkdir(assets);
  await link(outside, path.join(assets, 'regular.woff2'));
  await link(outside, path.join(assets, 'label.woff2'));
  await ageTree(build, old);
 }
 await rm(outside);
 expect(await sweep()).toEqual({ removed: 8, bytesFreed: 72, errors: 0 });
 expect(await quarantineEntries()).toEqual([]);
});

it('keeps an unexplained ctime change in quarantine and leaves the held tree alone on later sweeps', async () => {
 const item = await cacheBuild(state, 95);
 beforeUnlink.mockImplementationOnce(() => { throw Object.assign(new Error('Busy fixture'), { code: 'EBUSY' }); });
 expect((await sweep()).errors).toBe(1);
 const gc = path.join(state, 'builds', '.preview-gc');
 const { slot } = JSON.parse(await readFile(path.join(gc, item.id + '.json'), 'utf8')) as { slot: string };
 const sentinel = path.join(root, 'original');
 await link(path.join(gc, slot, item.id, 'output', 'index.html'), sentinel);
 const original = await stat(sentinel);
 await chmod(sentinel, (original.mode & 0o777) ^ 0o100);
 expect(await sweep()).toMatchObject({ removed: 0, errors: 1, held: 1, safetyRefusal: 'Quarantined entry changed' });
 beforeUnlink.mockClear();
 // Later sweeps account for this exact slot without reparsing its member inventory.
 await writeFile(path.join(state, 'builds', '.preview-gc', item.id + '.json'), '{');
 expect(await sweep()).toMatchObject({ removed: 0, errors: 0, held: 1, quarantinedBytes: 1 });
 expect(beforeUnlink).not.toHaveBeenCalled();
 expect(await readFile(sentinel, 'utf8')).toBe('A');
});

it('recovers interrupted quarantine during startup grace without inventorying live builds', async () => {
 const first = await cacheBuild(state, 97);
 const current = vi.fn(async () => undefined);
 expect(await sweep({ startupGrace: () => true, current })).toEqual({ removed: 0, bytesFreed: 0, errors: 0 });
 expect(await readdir(path.join(state, 'builds'))).toEqual([first.id]);
 beforeUnlink.mockImplementationOnce(() => { throw Object.assign(new Error('Busy fixture'), { code: 'EBUSY' }); });
 expect((await sweep()).errors).toBe(1);
 const other = await cacheBuild(state, 98);
 expect(await sweep({ startupGrace: () => true, current })).toEqual({ removed: 1, bytesFreed: 1, errors: 0 });
 expect(current).not.toHaveBeenCalled();
 expect(await builds()).toEqual([other.id]);
});

it('protects a failed candidate group while draining quarantine and collecting independent groups', async () => {
 const pending = await cacheBuild(state, 101);
 beforeUnlink.mockImplementationOnce(() => { throw new Error('Temporary I/O failure'); });
 expect((await sweep()).errors).toBe(1);
 const uncertain = await cacheBuild(state, 102, { record: {} });
 const newer = await cacheBuild(state, 103, { record: {} });
 const olderOther = await cacheBuild(state, 104, { record: { artboardId: 'other' } });
 const latestOther = await cacheBuild(state, 105, { record: { artboardId: 'other' } });
 failVerification.mockImplementation(id => id === newer.id);
 const verificationFailures = new Map<string, number>();
 const collected: string[] = [];
 const releaseIdleBuildWorkers = vi.fn();
 expect(await sweep({ verificationFailures, releaseIdleBuildWorkers, evicted: ids => { collected.push(...ids); } })).toMatchObject({ errors: 1, removed: 2 });
 expect(releaseIdleBuildWorkers).toHaveBeenCalledTimes(1);
 expect(collected).toEqual([pending.id, olderOther.id]);
 expect(await builds()).toEqual([uncertain.id, newer.id, latestOther.id]);
 failVerification.mockClear();
 expect(await sweep({ verificationFailures })).toMatchObject({ errors: 1, removed: 0 });
 expect(failVerification).not.toHaveBeenCalledWith(newer.id);
});

it.skipIf(process.platform !== 'linux')('retains unresolved external hard links without accepting a new inode timestamp', async () => {
 await mkdir(path.join(state, 'builds'), { recursive: true, mode: 0o700 });
 const item = await cacheBuild(state, 106);
 const member = path.join(item.build, 'output', 'index.html'), external = path.join(root, 'external');
 await link(member, external);
 await link(member, path.join(item.build, 'output', 'second'));
 await ageTree(item.build, old);
 expect(await sweep()).toMatchObject({ removed: 0, errors: 1, safetyRefusal: 'Preview file has unverified hard links' });
 expect((await stat(external)).nlink).toBe(3);
 await chmod(external, 0o600);
 expect(await sweep()).toMatchObject({ removed: 0, errors: 1, safetyRefusal: 'Preview file has unverified hard links' });
 expect(await builds()).toEqual([item.id]);
 expect(await readFile(external, 'utf8')).toBe('A');
});

it.skipIf(process.platform !== 'linux').each([true, false])('recovers a partial hard-link group only with its durable receipt (present=%s)', async present => {
 await mkdir(path.join(state, 'builds'), { recursive: true, mode: 0o700 });
 const item = await cacheBuild(state, 107);
 const member = path.join(item.build, 'output', 'index.html');
 await link(member, path.join(item.build, 'output', 'second'));
 await link(member, path.join(item.build, 'output', 'third'));
 await ageTree(item.build, old);
 let unlinks = 0;
 beforeUnlink.mockImplementation(() => { if (++unlinks === 2) throw new Error('Temporary I/O failure'); });
 expect(await sweep()).toMatchObject({ removed: 0, errors: 1, bytesFreed: 1, quarantinedBytes: 2 });
 beforeUnlink.mockReset();
 if (!present) {
  // Represent a crash after the kernel unlink but before a durable receipt.
  await rm(path.join(state, 'builds', '.preview-gc', 'links.sqlite'));
  expect(await sweep()).toMatchObject({ removed: 0, errors: 1, held: 1, quarantinedBytes: 2 });
  return;
 }
 expect(await sweep()).toEqual({ removed: 1, errors: 0, bytesFreed: 2 });
 expect(await quarantineEntries()).toEqual([]);
});

it('repairs a truncated hold and stops charging for a manually removed slot', async () => {
 const item = await cacheBuild(state, 108, { bytes: 12 });
 beforeUnlink.mockImplementationOnce(() => { throw new Error('Temporary I/O failure'); });
 await sweep();
 const gc = path.join(state, 'builds', '.preview-gc');
 const { slot } = JSON.parse(await readFile(path.join(gc, item.id + '.json'), 'utf8')) as { slot: string };
 const hold = path.join(gc, item.id + '.hold');
 await writeFile(hold, '{"bytes":');
 const keep = await cacheBuild(state, 109);
 const config = { ...overQuota, keepRecent: 2, maxBytes: 100, maxBuilds: 2 };
 expect(await sweep({ config })).toMatchObject({ removed: 0, errors: 0, held: 1, quarantinedBytes: 12 });
 expect(JSON.parse(await readFile(hold, 'utf8'))).toMatchObject({ slot, bytes: 12 });
 await rm(path.join(gc, slot), { recursive: true });
 expect(await sweep({ config: { ...config, maxBuilds: 1, maxBytes: 1 } })).toEqual({ removed: 0, errors: 0, bytesFreed: 0 });
 expect(await builds()).toEqual([keep.id]);
 await expect(stat(hold)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.skipIf(process.platform !== 'linux')('preserves a pending slot with a single alias when another build unlinks its sibling', async () => {
 await mkdir(path.join(state, 'builds'), { recursive: true, mode: 0o700 });
 const first = await cacheBuild(state, 110), second = await cacheBuild(state, 111);
 const sibling = path.join(second.build, 'output', 'index.html');
 await rm(sibling);
 await link(path.join(first.build, 'output', 'index.html'), sibling);
 await ageTree(second.build, old);
 beforeUnlink.mockImplementationOnce(() => { throw new Error('Temporary I/O failure'); });
 const policy = { protected: () => false };
 expect(await sweep(policy)).toMatchObject({ removed: 1, errors: 1, quarantinedBytes: 1 });
 expect(await sweep(policy)).toEqual({ removed: 1, bytesFreed: 1, errors: 0 });
});

it.skipIf(process.platform !== 'linux').each(['r+', 'w'])('retains shared assets until a pre-existing writable descriptor closes (%s)', async mode => {
 await mkdir(path.join(state, 'builds'), { recursive: true, mode: 0o700 });
 const item = await cacheBuild(state, 112);
 const file = path.join(item.build, 'output', 'index.html');
 const outside = path.join(root, 'asset');
 await link(file, outside);
 await link(file, path.join(item.build, 'output', 'alias'));
 const writer = await open(outside, mode);
 await rm(outside);
 await ageTree(item.build, old);
 const before = await stat(file, { bigint: true });
 const evicted = vi.fn();
 try {
  expect(await sweep({ evicted })).toMatchObject({ removed: 0, errors: 1, safetyRefusal: expect.stringContaining('read lease') });
  expect(await builds()).toEqual([item.id]);
  expect(await stat(file, { bigint: true })).toMatchObject({ ctimeNs: before.ctimeNs, nlink: 2n });
  expect(evicted).not.toHaveBeenCalled();
 } finally { await writer.close(); }
 expect(await sweep()).toMatchObject({ removed: 1, errors: 0 });
});

it.skipIf(process.platform !== 'linux')('isolates an unreadmitted slot and keeps only its shared live build available', async () => {
 await mkdir(path.join(state, 'builds'), { recursive: true, mode: 0o700 });
 const pending = await cacheBuild(state, 113), related = await cacheBuild(state, 114);
 const member = path.join(related.build, 'output', 'shared');
 await link(path.join(pending.build, 'output', 'index.html'), member);
 beforeUnlink.mockImplementationOnce(() => { throw new Error('Interrupted'); });
 expect(await sweep({ protected: id => id === related.id })).toMatchObject({ removed: 0, errors: 1 });
 const gc = path.join(state, 'builds', '.preview-gc');
 const { slot } = JSON.parse(await readFile(path.join(gc, pending.id + '.json'), 'utf8')) as { slot: string };
 await chmod(path.join(gc, slot), 0o755);
 const healthy = await cacheBuild(state, 115);
 await link(path.join(healthy.build, 'output', 'index.html'), path.join(healthy.build, 'output', 'alias'));
 const invalidated: string[] = [];
 const options = { protected: () => false, evicted: (ids: readonly string[]) => { invalidated.push(...ids); } };
 expect(await sweep(options)).toMatchObject({ removed: 1, held: 1 });
 expect(await builds()).toEqual([related.id]);
 expect(invalidated).toEqual([healthy.id]);
 expect(JSON.parse(await readFile(path.join(gc, pending.id + '.hold'), 'utf8'))).toMatchObject({ slot });
 expect(await sweep(options)).toMatchObject({ removed: 0, held: 1 });
 expect(invalidated).toEqual([healthy.id]);
 await chmod(path.join(gc, slot), 0o700);
 expect(await sweep(options)).toMatchObject({ removed: 2, errors: 0 });
});

it('retries a failed verification after elapsed backoff across a wall clock rollback', async () => {
 const item = await cacheBuild(state, 116, { record: {} });
 const failures = new Map<string, number>();
 failVerification.mockImplementation(id => id === item.id);
 expect(await sweep({ verificationFailures: failures })).toMatchObject({ errors: 1 });
 failVerification.mockReset();
 const wall = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 86_400_000);
 const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 16 * 60_000);
 try {
  expect(await sweep({ verificationFailures: failures })).toMatchObject({ errors: 0 });
  expect(failVerification).toHaveBeenCalledWith(item.id);
 } finally { clock.mockRestore(); wall.mockRestore(); }
});

it.skipIf(process.platform !== 'linux')('checks the kernel lease again at unlink after admission', async () => {
 await mkdir(path.join(state, 'builds'), { recursive: true, mode: 0o700 });
 const item = await cacheBuild(state, 117);
 const file = path.join(item.build, 'output', 'index.html');
 await link(file, path.join(item.build, 'output', 'alias'));
 await ageTree(item.build, old);
 const before = await stat(file, { bigint: true });
 let writer: Awaited<ReturnType<typeof open>> | undefined;
 beforeUnlink.mockImplementationOnce(async directory => { writer = await open(path.join(directory, 'alias'), 'r+'); });
 try {
  expect(await sweep()).toMatchObject({ removed: 0, errors: 1, bytesFreed: 0, safetyRefusal: expect.stringContaining('read lease') });
  expect(await writer?.stat({ bigint: true })).toMatchObject({ ctimeNs: before.ctimeNs, nlink: 2n });
 } finally { await writer?.close(); }
 expect(await sweep()).toMatchObject({ removed: 1, errors: 0 });
});

it.skipIf(process.platform !== 'linux')('resumes a pending sibling after a shared quarantine slot regains private access', async () => {
 await mkdir(path.join(state, 'builds'), { recursive: true, mode: 0o700 });
 const a = await cacheBuild(state, 118), b = await cacheBuild(state, 119);
 const member = path.join(b.build, 'output', 'index.html');
 await rm(member);
 await link(path.join(a.build, 'output', 'index.html'), member);
 beforeUnlink.mockImplementation(() => { throw new Error('Temporarily busy'); });
 const policy = { protected: () => false };
 expect(await sweep(policy)).toMatchObject({ removed: 0, errors: 2 });
 beforeUnlink.mockReset();
 const gc = path.join(state, 'builds', '.preview-gc');
 const { slot } = JSON.parse(await readFile(path.join(gc, a.id + '.json'), 'utf8')) as { slot: string };
 await chmod(path.join(gc, slot), 0o755);
 expect(await sweep(policy)).toMatchObject({ removed: 0, errors: 1, held: 1 });
 await expect(stat(path.join(gc, b.id + '.hold'))).rejects.toMatchObject({ code: 'ENOENT' });
 await chmod(path.join(gc, slot), 0o700);
 expect(await sweep(policy)).toEqual({ removed: 2, errors: 0, bytesFreed: 2 });
});

it.runIf(process.platform === 'linux' || process.platform === 'darwin')('evicts a shared POSIX file only with an inode change witness and preserves its atime', async () => {
 await mkdir(path.join(state, 'builds'), { recursive: true, mode: 0o700 });
 const item = await cacheBuild(state, 123);
 const file = path.join(item.build, 'output', 'index.html');
 await link(file, path.join(item.build, 'output', 'alias'));
 const handle = await open(file);
 try {
  const before = await handle.stat({ bigint: true });
  const claim = vi.fn(() => () => {}), evicted = vi.fn();
  const result = await sweep({ protected: () => false, beginEviction: claim, evicted });
  if (process.platform === 'darwin') {
   expect(result).toMatchObject({ removed: 0, errors: 1, safetyRefusal: expect.stringContaining('inode change witness') });
   expect(claim).not.toHaveBeenCalled();
   expect(evicted).not.toHaveBeenCalled();
   expect(await builds()).toEqual([item.id]);
   expect(await handle.stat({ bigint: true })).toMatchObject({ nlink: 2n, ctimeNs: before.ctimeNs });
  } else {
   expect(result).toEqual({ removed: 1, bytesFreed: 2, errors: 0 });
   expect(await handle.stat({ bigint: true })).toMatchObject({ nlink: 0n, atimeNs: before.atimeNs });
  }
 } finally { await handle.close(); }
});

it.skipIf(process.platform !== 'linux').each(['journaled', 'replaced', 'marker write failure'])('withdraws shared inodes when drain holds an admitted slot (%s)', async scenario => {
 await mkdir(path.join(state, 'builds'), { recursive: true, mode: 0o700 });
 const pending = await cacheBuild(state, 120), related = await cacheBuild(state, 121);
 const output = path.join(pending.build, 'output'), live = path.join(related.build, 'output', 'index.html');
 await writeFile(path.join(output, 'other'), 'old');
 // Keep the shared name in the slot when the first member fails verification.
 const names: string[] = [];
 for await (const entry of await opendir(output)) names.push(entry.name);
 const [first, second] = names;
 if (!first || !second) throw new Error('Missing quarantine fixture members');
 if (scenario !== 'replaced') {
  await rm(live);
  await link(path.join(output, second), live);
 }
 beforeUnlink.mockImplementationOnce(() => { throw new Error('Interrupted'); });
 expect(await sweep({ protected: id => id === related.id })).toMatchObject({ removed: 0, errors: 1 });
 const gc = path.join(state, 'builds', '.preview-gc');
 const { slot } = JSON.parse(await readFile(path.join(gc, pending.id + '.json'), 'utf8')) as { slot: string };
 const retained = path.join(gc, slot, pending.id, 'output');
 await writeFile(path.join(retained, first), 'changed');
 if (scenario === 'replaced') {
  const alias = path.join(retained, second);
  await rm(alias);
  await link(live, alias);
 }
 const healthy = await cacheBuild(state, 122);
 await link(path.join(healthy.build, 'output', 'index.html'), path.join(healthy.build, 'output', 'alias'));
 const failMarker = scenario === 'marker write failure';
 if (failMarker) beforeRename.mockImplementation(filename => {
  if (path.basename(filename).startsWith(pending.id + '.hold.')) throw new Error('Hold marker write failed');
 });
 const claimed: string[] = [], invalidated: string[] = [];
 const result = await sweep({
  protected: () => false,
  beginEviction(id) { claimed.push(id); return () => {}; },
  evicted(ids) { invalidated.push(...ids); },
 });
 expect(result).toMatchObject({ removed: 1, errors: failMarker ? 2 : 1, held: 1, safetyRefusal: 'Quarantined entry changed' });
 expect(await builds()).toEqual([related.id]);
 expect(claimed).toEqual([healthy.id]);
 expect(invalidated).toContain(healthy.id);
 expect(invalidated).not.toContain(related.id);
 expect((await stat(live)).nlink).toBe(2);
 const marker = path.join(gc, pending.id + '.hold');
 if (failMarker) await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
 else expect(JSON.parse(await readFile(marker, 'utf8'))).toMatchObject({ slot });
});

it.skipIf(process.platform !== 'linux').each([
 { journal: 'missing', marker: 'new' }, { journal: 'invalid', marker: 'new' },
 { journal: 'missing', marker: 'orphan' }, { journal: 'missing', marker: 'journal' },
])('withdraws an admitted orphan before live eviction ($journal journal, $marker hold)', async ({ journal, marker }) => {
 await mkdir(path.join(state, 'builds'), { recursive: true, mode: 0o700 });
 const pending = await cacheBuild(state, 124), related = await cacheBuild(state, 125);
 const shared = path.join(related.build, 'output', 'alias');
 await link(path.join(pending.build, 'output', 'index.html'), shared);
 beforeUnlink.mockImplementationOnce(() => { throw new Error('Interrupted'); });
 expect(await sweep({ protected: id => id === related.id })).toMatchObject({ removed: 0, errors: 1 });
 const gc = path.join(state, 'builds', '.preview-gc'), journalPath = path.join(gc, pending.id + '.json');
 const { slot } = JSON.parse(await readFile(journalPath, 'utf8')) as { slot: string };
 const markerPath = path.join(gc, (marker === 'journal' ? pending.id : slot) + '.hold');
 const healthy = await cacheBuild(state, 126);
 await link(path.join(healthy.build, 'output', 'index.html'), path.join(healthy.build, 'output', 'alias'));
 const inventory = PreviewLinkChanges.prototype.inventorySlot;
 const admitted = vi.spyOn(PreviewLinkChanges.prototype, 'inventorySlot').mockImplementationOnce(async function (this: PreviewLinkChanges, scan) {
  await inventory.call(this, scan);
  if (journal === 'invalid') await writeFile(journalPath, '{');
  else await rm(journalPath);
  if (marker !== 'new') await writeFile(markerPath, JSON.stringify(marker === 'journal' ? { bytes: 1, slot } : { bytes: 1 }));
 });
 const claimed: string[] = [], invalidated: string[] = [];
 try {
  const result = await sweep({ protected: () => false,
   beginEviction(id) { claimed.push(id); return () => {}; },
   evicted(ids) { invalidated.push(...ids); },
  });
  expect(admitted).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ removed: 1, held: 1, errors: marker === 'new' ? 1 : 0, quarantinedBytes: 1 });
  expect(claimed).toEqual([healthy.id]);
  expect(invalidated).toEqual([healthy.id]);
  expect(await builds()).toEqual([related.id]);
  expect((await stat(shared)).nlink).toBe(2);
  expect(JSON.parse(await readFile(markerPath, 'utf8'))).toMatchObject({ bytes: 1 });
 } finally { admitted.mockRestore(); }
});
