import { DesignError } from '../../contracts/common.js';
import { planArtboardOutput, renderEntryModule } from '../../contracts/render-adapters.js';
import { inspectLegacySource, isLegacyCaptureScript, legacyPublicModules, legacyScriptExtensions, systemCapturePlan } from './html.js';
import type { DsCaptureTarget, EntryPlan, FrameworkAdapter } from './types.js';

export function legacyReactSourcePath(path: string): string {
 if (!path.includes('%')) return path;
 try {
  if (/%(?:25|2f|5c)/i.test(path)) throw new Error('Encoded percent or path separator');
  const decoded = decodeURIComponent(path);
  if (/[#\p{Cc}]/u.test(decoded)) throw new Error('Reserved character in React entry path');
  planArtboardOutput({ kind: 'react', path: decoded });
  return decoded;
 } catch {
  throw new DesignError('invalid_input', 'Invalid React entry path');
 }
}

function reactCapturePlan(target: DsCaptureTarget): EntryPlan {
 if (!target.component) return systemCapturePlan(target);
 const { source, exportName } = target.component;
 if (source.kind !== 'react' || !isLegacyCaptureScript(source.path)) {
  throw new DesignError('unsupported_adapter', 'A legacy React component capture needs a React module');
 }
 const selectedExport = exportName ?? source.exportName ?? 'default';
 const propsJson = JSON.stringify(target.samples.map(sample => sample.props));
 const module = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import * as preview from ${JSON.stringify('./' + source.path)};
const props = JSON.parse(${JSON.stringify(propsJson)});
document.querySelectorAll('.ds-capture-sample').forEach((sample, index) => {
 createRoot(sample).render(createElement(preview[${JSON.stringify(selectedExport)}], props[index]));
});`;
 return systemCapturePlan(target, module);
}

export const reactAdapter: FrameworkAdapter = Object.freeze<FrameworkAdapter>({
 id: 'react',
 publicModules: legacyPublicModules,
 extensions: legacyScriptExtensions,
 inspect: inspectLegacySource,
 entry(target) {
  if (target.kind === 'system-screenshot') return reactCapturePlan(target);
  if (target.entry.kind !== 'react') throw new DesignError('unsupported_adapter', 'React adapter requires a React entry');
  const source = legacyReactSourcePath(target.entry.path);
  const outputEntry = planArtboardOutput({ ...target.entry, path: source });
  const exportName = target.entry.exportName ?? 'default';
  const module = [
   "import React from 'react';import{createRoot}from'react-dom/client';",
   `import*as entry from ${JSON.stringify('./' + source)};`,
   `const Component=entry[${JSON.stringify(exportName)}];`,
   "const root=createRoot(document.getElementById('root'));",
   'const draw=(props)=>root.render(React.createElement(Component,{...window.__HELPRA_SCENARIO__.fixture,...props,scenario:window.__HELPRA_SCENARIO__.id}));',
   "draw({});addEventListener('helpra-scenario-props',event=>draw(event.detail));",
  ].join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="./${renderEntryModule}"></script></body></html>`;
  return { outputEntry, html, module };
 },
 // JSX and the shared input guard belong to the legacy Vite host.
 async plugins() { return []; },
});
