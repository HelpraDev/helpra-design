import { DesignError } from '../../contracts/common.js';
import { planArtboardOutput, planDsOutput, renderEntryModule } from '../../contracts/render-adapters.js';
import type { DsCaptureTarget, EntryPlan, FrameworkAdapter, SourceFacts, SourceUnit } from './types.js';

export const legacyPublicModules = Object.freeze([
 'react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client', 'scheduler', 'lucide-react',
]);
// Both legacy framework routes allow JSX through Vite's bundled Oxc transform.
export const legacyPreviewJsx = Object.freeze({ runtime: 'automatic', importSource: 'react', development: false } as const);

// Match the legacy capture loader's [cm]?[jt]sx? input, which it transpiles before bundling.
export const legacyScriptExtensions: readonly string[] = Object.freeze([
 '.js', '.jsx', '.ts', '.tsx', '.cjs', '.cjsx', '.cts', '.ctsx', '.mjs', '.mjsx', '.mts', '.mtsx',
]);

export function isLegacyCaptureScript(path: string): boolean {
 const dot = path.lastIndexOf('.');
 return dot >= 0 && legacyScriptExtensions.includes(path.slice(dot));
}

export async function inspectLegacySource(unit: SourceUnit): Promise<SourceFacts> {
 const { inputReferences } = await import('../input-references.js');
 const references = inputReferences(unit.owner, new TextEncoder().encode(unit.text));
 // Legacy discovery supplies dependency names. It has no source-coordinate facts.
 return {
  blocks: [], references: references.map(reference => ({ ...reference, owner: unit.owner })),
  markers: [], imports: [], nodes: [], literals: [], warnings: [], partial: true,
  styleFacts: [], exports: [], uses: [],
  coverage: { complete: false, reasons: ['legacy_reference_discovery_only'] },
 };
}

function attributeValue(value: string): string {
 return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function systemCapturePlan(target: DsCaptureTarget, module?: string, bootstrap = ''): EntryPlan {
 const variantKey = target.component?.variantKey;
 const variant = variantKey == null ? '' : ` data-variant="${attributeValue(variantKey)}"`;
 const samples = target.samples.map(({ themeId }) =>
  `<article data-theme="${attributeValue(themeId)}"><div class="ds-capture-sample"${variant}></div></article>`,
 ).join('');
 const script = module === undefined ? '' : `<script type="module" src="./${renderEntryModule}"></script>`;
 const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><main>${samples}</main>${bootstrap}${script}</body></html>`;
 return { outputEntry: planDsOutput(target), html, ...(module === undefined ? {} : { module }) };
}

// The hook must run before the module evaluates its static imports.
const webComponentBootstrap = `<script>{
 const define = customElements.define.bind(customElements);
 customElements.define = (name, ...args) => {
  globalThis.__dsRegisteredTag ??= name;
  return define(name, ...args);
 };
}</script>`;

export const htmlAdapter: FrameworkAdapter = Object.freeze<FrameworkAdapter>({
 id: 'html',
 publicModules: legacyPublicModules,
 extensions: Object.freeze(['.html', '.htm', ...legacyScriptExtensions]),
 inspect: inspectLegacySource,
 entry(target, inputs) {
  if (target.kind === 'system-screenshot') {
   if (!target.component) return systemCapturePlan(target);
   const { source } = target.component;
   if (source.kind !== 'html' || !isLegacyCaptureScript(source.path)) {
    throw new DesignError('unsupported_adapter', 'A legacy HTML component capture needs a Web Component module');
   }
   const module = `import ${JSON.stringify('./' + source.path)};
for (const sample of document.querySelectorAll('.ds-capture-sample')) {
 const tag = globalThis.__dsRegisteredTag;
 if (tag) sample.append(document.createElement(tag));
}`;
   return systemCapturePlan(target, module, webComponentBootstrap);
  }
  if (target.entry.kind !== 'html') throw new DesignError('unsupported_adapter', 'HTML adapter requires an HTML entry');
  const outputEntry = planArtboardOutput(target.entry);
  const bytes = inputs.get(outputEntry);
  if (!bytes) throw new DesignError('missing_reference', 'Entrypoint is missing from verified inputs');
  return { outputEntry, html: new TextDecoder().decode(bytes) };
 },
 // The legacy HTML route has no framework-specific Vite plugins.
 async plugins() { return []; },
});
