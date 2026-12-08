import path from 'node:path';
import { DesignError } from '../../contracts/common.js';
import {
 FRAMEWORK_IDS, STYLE_IDS, selectPreviewOutput,
 type AdapterId, type FrameworkId, type PreviewOutputSelection, type SourcedPreviewOutput, type StyleId,
} from '../../contracts/render-adapters.js';
import type { RenderRecord } from '../../contracts/render.js';
import { isMissing, readProjectFile } from '../../project/paths.js';
import { cssAdapter } from './css.js';
import { cssModulesAdapter } from './css-modules.js';
import { htmlAdapter } from './html.js';
import { reactAdapter } from './react.js';
import type { AdapterRegistry, FrameworkAdapter, FrameworkAdapterRegistry, StyleAdapter, StyleAdapterRegistry } from './types.js';

export function createAdapterRegistry<K extends AdapterId, A extends { readonly id: K }>(
 knownIds: readonly K[], adapters: readonly A[],
): AdapterRegistry<K, A> {
 const known = new Map<string, K>(knownIds.map(id => [id, id]));
 const entries = new Map<K, A>();
 for (const adapter of adapters) {
  const id = adapter.id;
  if (!known.has(id)) throw new DesignError('unsupported_adapter', 'Unsupported adapter ID: ' + id);
  if (entries.has(id)) throw new DesignError('invalid_input', 'Duplicate adapter ID: ' + id);
  entries.set(id, Object.freeze({ ...adapter }));
 }
 return Object.freeze({
  ids: Object.freeze([...entries.keys()]),
  require(id: string, enabled: ReadonlySet<AdapterId>): A {
   const knownId = known.get(id);
   if (knownId !== undefined) {
    if (!enabled.has(knownId)) throw new DesignError('adapter_disabled', 'Adapter is disabled: ' + knownId);
    const adapter = entries.get(knownId);
    if (adapter) return adapter;
   }
   throw new DesignError('unsupported_adapter', 'Unsupported renderer adapter');
  },
 });
}

export function createFrameworkAdapterRegistry(adapters: readonly FrameworkAdapter[] = [htmlAdapter, reactAdapter]): FrameworkAdapterRegistry {
 return createAdapterRegistry<FrameworkId, FrameworkAdapter>(FRAMEWORK_IDS, adapters.map(adapter => ({
  ...adapter,
  publicModules: Object.freeze([...adapter.publicModules]),
  extensions: Object.freeze([...adapter.extensions]),
 })));
}

export function createStyleAdapterRegistry(adapters: readonly StyleAdapter[] = [cssAdapter, cssModulesAdapter]): StyleAdapterRegistry {
 return createAdapterRegistry<StyleId, StyleAdapter>(STYLE_IDS, adapters);
}

export const frameworkAdapterRegistry = createFrameworkAdapterRegistry();
export const styleAdapterRegistry = createStyleAdapterRegistry();

/**
 * Read and label the same file in one path. The compatibility loader exposes only
 * the output root, which is also attached when it reads the global fallback file.
 */
export async function loadSourcedPreviewOutput(
 state: string, record: RenderRecord,
): Promise<{ selected: PreviewOutputSelection; output: SourcedPreviewOutput }> {
 const [{ persistedBuiltOutputSchema }, { previewBuildsRoot }, { resolvePreviewOutput }, { replayOutputManifest }] =
  await Promise.all([
   import('../build.schemas.js'), import('../preview-build-paths.js'),
   import('../preview-output-generation.js'), import('../preview-output-store.js'),
  ]);
 const builds = await previewBuildsRoot(state);
 const root = await resolvePreviewOutput(path.join(builds, record.renderId));
 const selected = selectPreviewOutput(record.renderId, root);
 const options = { requireCanonicalRoot: true, maxBytes: 2 * 1024 ** 2 };
 const decode = (bytes: Buffer) => {
  try { return persistedBuiltOutputSchema.parse(JSON.parse(bytes.toString('utf8'))); }
  catch { throw new DesignError('render_not_found', 'Preview manifest is invalid'); }
 };
 const replay = await readProjectFile(root, replayOutputManifest, { ...options, internal: true }, decode)
  .catch((error: unknown) => { if (!isMissing(error)) throw error; });
 if (replay) return { selected, output: { ...replay, root, manifestSource: 'replay', manifestRoot: root } };

 const manifest = await readProjectFile(path.join(path.dirname(builds), 'renders'), record.renderId + '.output.json', options, decode);
 return { selected, output: { ...manifest, root, manifestSource: 'legacy-output' } };
}
